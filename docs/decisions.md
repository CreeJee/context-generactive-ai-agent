# 결정 기록

확정한 제품·설계 결정을 주제별로 모은다. 주제 안에서는 오래된 결정부터 날짜순으로 적고, 뒤의 결정이 앞의 결정을 대체할 수 있다. 측정 수치와 실험 근거는 결정이 기댄 증거로 함께 남긴다.

새 결정은 맞는 주제의 끝에 `### 제목 (YYYY-MM-DD)` 형식으로 추가한다.

이 문서는 기록이다. 지금 동작은 코드와 [vocabulary.md](vocabulary.md)로 확인한다. 본문이 가리키는 문서가 저장소에 없으면 2026-12-28에 지운 것이다. `git show 4ffb3c249:<경로>`로 읽는다.

## 목차

1. [범위와 개발 원칙](#범위와-개발-원칙)
2. [Effect 런타임과 진단](#effect-런타임과-진단)
3. [인증·모델·공급자](#인증모델공급자)
4. [대화·실행·기록](#대화실행기록)
5. [Goal·Workflow·Durable 실행](#goalworkflowdurable-실행)
6. [기억·검색·평가](#기억검색평가)
7. [도구·권한·외부 연동](#도구권한외부-연동)
8. [UI·클라이언트](#ui클라이언트)
9. [배포·개발 환경·성능](#배포개발-환경성능)
10. [테스트](#테스트)

## 범위와 개발 원칙

### 범위와 구조 (2026-09-15)

- PRD 전체(R01-R19)를 단계별로 옮기되, 연구용 계약(예산 원장, r00x 평가 등)은 가져오지 않고 직관적인 구조로 다시 만든다.
- `apps/agent`는 React Router(framework mode) 라우트와 UI, `packages/memory-agent`는 서버 로직, `packages/turbovec`는 벡터 인덱스 네이티브 모듈.
- 스택: Effect.ts(서비스, Layer, 타입 있는 오류) + Effect Schema. TanStack AI 도구 스키마는 `toToolSchema`로 Standard JSON Schema를 붙여 넘긴다.
- workspace는 등록한 프로젝트다. 세션, 기억, 권한 설정은 프로젝트에 속한다. 프로젝트는 두 방법으로 등록한다:
  - 실행 파일을 그 폴더에서 실행하거나 폴더를 넘긴다(`context-agent [폴더]`). 이미 등록돼 있으면 그 프로젝트를 고르고, 브라우저를 그 프로젝트가 선택된 화면(`?project=<id>`)으로 연다. 사용자가 그 폴더에서 직접 실행한 것을 브라우저에서 추가한 것과 같은 명시적 의사로 본다.
  - 실행 위치가 실제 작업 폴더가 아니면(Finder 더블클릭의 `/`, 홈 폴더, 저장 루트 안) 프로젝트를 만들지 않고 목록만 보여준다. 폴더를 직접 넘기면 그 폴더를 쓴다.
  - 브라우저에서 절대 경로로 추가한다(프로젝트 선택 옆 버튼 → 대화상자).
  - 두 방법 모두 같은 API(`POST /api/projects`)와 경로 검사(실제 경로, 저장 루트와 겹침 거부, 중복)를 거친다.
- 앱이 이미 떠 있는 포트에서 다시 실행하면 서버를 또 띄우지 않는다. 떠 있는 앱에 폴더를 넘기고 브라우저만 연 뒤 끝낸다. 저장 루트당 서버는 하나만 뜰 수 있어서다(벡터 인덱스 잠금). 포트를 다른 프로그램이 쓰고 있으면 `--port`를 안내한다.
- 저장 루트는 `~/.context-generactive-agent`.

### 개발 규칙 (2026-09-15)

- Node는 루트 `.node-version`(26.12.1)으로 고정한다. vite-plus와 fnm(`--use-on-cd`)이 모두 이 파일을 읽어 셸, 테스트, 패키징이 같은 버전을 쓴다. 실행 파일 빌드(`vp pack --exe`, Node SEA)에 25.7 이상이 필요하고, 배포 런타임과 개발 런타임을 같게 두기 위해서다.
- 앱 개발 서버 인자는 `vp run dev --host 127.0.0.1 --port 5174`처럼 `--` 없이 넘긴다.
- 모노레포 빌드 순서와 캐시는 turborepo를 두지 않고 Vite+의 Vite Task(`vp run`)로 한다. 이미 쓰는 도구에 `dependsOn`, 입력과 출력 캐시가 있어서, 태스크 그래프와 캐시를 두 곳에 나누지 않기 위해서다.
  - 루트 `build`(`pnpm build` 또는 `vp run build`)가 turbovec → memory-agent → agent 순서로 빌드한다. 각 패키지의 `build`와 memory-agent `test`, agent `package`는 workspace 의존성의 `build` 뒤에 돈다(`vite.config.ts`의 `run.tasks`).
  - turbovec `build`(cargo)는 크레이트 파일(`src/`, `build.rs`, `Cargo.toml`, `Cargo.lock`, 빌드 스크립트)만 입력으로, `memory-turbovec.node`를 출력으로 둔다. 자동 추적은 cargo의 `target/`, `~/.cargo` 읽기까지 담아 맞지 않는다. 캐시가 맞으면 cargo 없이 애드온을 복원한다.
  - memory-agent `vp pack`은 선언 파일을 만들지 않는다. 앱이 TypeScript 소스를 바로 쓰고, 선언 생성이 memory-agent 의존성이 아닌 undici-types의 전역 `Response`를 이름 붙이지 못해 빌드가 실패했다. 이 원인과 처리는 아래 '타입 검사 (2026-09-16)'에 있다.
- 변형은 리터럴 태그를 가진 서로소 유니온으로 표현하고 `switch`로 분기한다. `"key" in obj` 식 판별은 쓰지 않는다. 라이브러리 유니온이 깔끔하게 구분되지 않으면 경계에서 한 번 우리 유니온으로 바꾼다.

### 타입 검사 (2026-09-16)

- 각 패키지의 `typecheck` 태스크(`tsc`, agent는 `react-router typegen && tsc`)를 루트 `vp run typecheck`와 `ready`에서 돌린다. `vp check`의 타입 검사는 선언 이식성 에러(TS2883 등)를 잡지 않아서, memory-agent의 에러가 드러나지 않았다.
  - `typecheck`는 캐시하지 않는다(`cache: false`). Vite Task의 파일 추적은 TypeScript 7 `tsc`가 실행 파일을 찾는 경로만 기록하고, 네이티브 바이너리가 읽는 `tsconfig.json`과 소스는 기록하지 않는다. 캐시하면 소스가 바뀌어도 이전 통과를 재생한다. `package.json` 스크립트에는 태스크별 설정을 줄 수 없어서 각 `vite.config.ts`의 `run.tasks`에 둔다.
- DOM 라이브러리가 없는 패키지에서 `Response.json()`과 `new Response()`는 전역 `Response`가 아니라 undici-types의 `Response`를 돌려준다. `@types/node`가 값 `Response`를 `typeof undici.Response`로 선언하기 때문이다. 이 타입이 추론된 export 타입에 들어가면, undici-types가 의존성이 아니어서 이름을 쓸 수 없다. 응답을 만드는 헬퍼의 반환 타입을 전역 `Response`로 적어 막는다(memory-agent `src/agent/chat.ts`의 `json`).
  - `undici-types`를 의존성으로 두거나 `lib`에 `dom`을 넣지는 않는다. 앞의 것은 `@types/node`가 쓰는 버전과 계속 맞춰야 하고, 뒤의 것은 서버 패키지에 브라우저 전역이 섞인다.

### 앱 설정 위치를 모델에 알리기 (2026-09-17)

- 기본 지침에 앱 설정 파일 위치를 적는다. 외부 ACP 에이전트(`<저장소>/agents.json`, `<프로젝트>/.agents/agents.json`), MCP 서버(`<저장소>/mcp.json`, `<프로젝트>/.mcp.json`), skill 폴더(`~/.agents/skills`, `<프로젝트>/.agents/skills`), 앱 설정(`<저장소>/config.json`)이다.
  - 이유: 모델이 "codex 에이전트를 다시 등록해 줘" 같은 요청에서 설정 파일을 찾지 못했다.
- 저장소 폴더는 계정 로그인과 기억 DB가 있어서 file 도구의 거부 대상 그대로 둔다. 그 안의 파일은 사용자에게 바꿀 내용을 보여 주거나, 승인을 거치는 run_shell로 다루라고 적는다. 추가하거나 바꾼 에이전트와 MCP 서버는 사용자가 설정에서 신뢰하기 전에는 쓰이지 않는다.

### 하네스 어댑터 조사 범위 (2026-09-30)

- TanStack AI Codex·Claude Code 하네스는 기존 `SubscriptionTextAdapter`를 대체하지 않고 별도 비밀 없는 호환성 테스트로만 비교한다. 설치 버전·이벤트 매핑·도구 승인·세션 재개·계정 고정·샌드박스 경계의 검증과 미확인은 [H1 결과](./harness-compatibility-h1.md)에 기록한다.
- 하네스 이벤트의 run 토큰 수는 공급자 구독 잔여 한도가 아니다. 인증 정책과 계정별 허용된 쿼터 경로가 확인되지 않은 동안 실제 어댑터 전환이나 숫자형 한도 표시는 결정하지 않는다. Anthropic의 제3자 Claude.ai 로그인 제한은 별도 차단 조건으로 유지한다.

### 에이전트 백엔드 Effect-first 원칙 (2026-10-03)

- 사용자 지시에 따라 현재 작업과 이후의 에이전트 백엔드 구현·수리·리팩터링은 Effect다운 설계와 코드 스타일을 기본으로 한다. `packages/memory-agent`와 `apps/agent`의 백엔드 실행·라우터·생명주기 모듈에 적용한다.
- 서비스·의존성은 `Context`/`Layer`, 예상 가능한 실패는 tagged typed error와 경계 `Schema`, 자원 수명은 `Scope`/`acquireRelease`, 동시 실행·취소는 Fiber/interruption으로 모델링한다.
- 외부 Promise·콜백·Node API·SDK의 변환은 좁은 상호운용 경계에 둔다. 명령형 비즈니스 로직을 Effect로 겉포장한 것만으로 전환을 완료했다고 하지 않는다. 부수 효과 없는 계산은 순수 함수로 둘 수 있다.
- 기존 HMR·Goal·run·OAuth·owner 보호는 유지하며, Effect 전환의 검증과 남은 위반을 단계별로 기록한다. 이 원칙을 저장한 사실은 현재 모든 백엔드 코드가 이미 전환됐다는 뜻이 아니다.

### 프로젝트 AGENTS.md의 경로별 적용 (2026-10-05)

- 메인 채팅과 내부 서브에이전트는 실행 시작 시 프로젝트 루트의 `AGENTS.md` 본문을 읽고, Node.js 내장 `glob`으로 하위 `AGENTS.md`의 위치 목록만 수집한다. `node_modules`·`.git`·자격 증명 경로는 탐색에서 제외하며 기존 파일 도구가 거절하는 링크 파일은 목록에 넣지 않는다. 보고서 전용 실행에는 작업 디렉터리 지침을 추가하지 않는다.
- 모델은 작업 디렉터리에 해당하는 지침을 기존 `read_file`로 전체 읽는다. 루트에서 해당 경로까지 순서대로 읽고, 각 문서를 그 디렉터리와 하위 경로에만 적용한다. 관계없는 폴더의 본문을 미리 주입하지 않는다. 문서를 수정했거나 새 디렉터리로 들어가면 다시 확인하도록 안내한다.
- 도구 인수 해석·접근 범위 추적·지침 변경 비교·호출 차단과 재시도는 구현하지 않는다. 경로별 지침 읽기는 모델에 전달하는 작업 규칙이며 런타임의 실행 승인 조건이 아니다. 기존 도구 실행과 권한 승인 흐름을 유지한다. 목록과 루트 본문은 다음 실행에서 새로 수집한다.
- Effect 의존성 문서 읽기 요구는 루트 지침에서 제거하고 `packages/memory-agent/AGENTS.md`에 둔다. 해당 패키지에서 Effect 코드를 작성하거나 변경할 때 저장소 루트의 설치본 문서를 읽는다.

### 하위호환 기준 (2026-10-12)

- 하위호환의 기준점은 GitHub의 마지막 정식(비 canary) 릴리스다. 2026-10-12 현재 `0.0.13`(2026-09-26)이다. `0.0.12-canary-*`, `0.0.14-canary1` 같은 canary 릴리스는 기준이 아니다.
- 기준 릴리스에서 현재 빌드로의 업그레이드는 사용자 데이터(DB, 대화, 기억, 로그인)를 보존해야 한다. 현재 빌드에서 기준 릴리스로의 downgrade, canary 사이의 호환은 요구하지 않는다.
- 앞의 결정에서 "0.0.13 기준"(2026-10-07)과 "미출시라 구 release를 요구하지 않음"(2026-10-11)은 이 규칙의 두 면이다. 새 정식 릴리스가 나오면 기준점도 그 릴리스로 옮긴다.

### 클라이언트가 폴더를 열면 앱이 따라간다 (2026-12-02)

- 에디터 같은 ACP 클라이언트가 폴더에서 세션을 열 때도 데스크톱 앱과 같은 경험을 준다: 앱이 안 떠 있으면 브리지가 앱을 자동으로 실행하고, 폴더가 등록돼 있지 않으면 자동으로 등록한다. 브리지는 `context-agent [폴더]`가 이미 하던 일을 클라이언트 대신 해 주는 것뿐이다.
- 자동 등록·자동 실행에도 `context-agent <폴더>`의 검사를 그대로 거친다: 실제 경로와 디렉터리인지, 저장 루트와 겹치지 않는지(앱 `POST /api/projects` 검사), 파일시스템 루트·홈 폴더·실행 파일 폴더는 거부한다(브리지 검사). 이미 등록된 폴더는 검사 없이 그 프로젝트를 쓴다.
- 앱 자동 실행은 패키지된 실행 파일(Node SEA)과 `vp pack` 번들만 한다. 같은 실행 파일을 폴더 인자로 다시 실행하는 것이 가장 확실한 시작 방법이다. 소스 체크아웃에서는 앱을 직접 실행해야 하고, 브리지는 `app_start_failed`로 안내한다.
- 클라이언트는 `_meta["context-agent"]`로 세션의 제목과 모델을 넘길 수 있다. 세션 제목은 대화를 만들 때 같이 적고, `POST /api/sessions/:session`(`SessionChange.Rename`)으로 나중에 바꾼다. 모델은 세션별 값(`POST /api/sessions/:session/model`)으로 적용한다.
- t3code 포크는 이 브리지를 `context-agent acp`로 실행하는 전용 provider를 만들어 붙는다.

### 미등록 저장소 폴백 (2026-12-02)

- 저장소 루트가 아직 등록돼 있지 않으면(worktree 폴더가 저장소의 프로젝트로 이어지는 1단계에서도 같은 규칙이다) 그 폴더 자체를 새 프로젝트로 등록한다. 폴백을 유지하고, 중단하거나 저장소 루트를 만들어 등록하지 않는다.
- 이유: 저장소 루트가 미등록이면 어차피 자동 등록이 일어나야 하고, 등록 위치는 앱에서 언제든 고칠 수 있다. 클라이언트가 폴더를 열 때마다 거절·경고를 띄워 앱 사용자를 막지 않는다.

## Effect 런타임과 진단

### Effect v4 전환 (2026-09-24)

- Effect는 `4.0.0-rc.117`을 사용한다. 서비스는 `Context.Service`, 복구 가능한 실패는 tagged typed error, 순차적인 내부 흐름은 `Effect.gen`으로 표현한다.
- 도구 입력에서 생략 가능한 키는 `Schema.optionalKey`로 선언한다. v4의 `Schema.optional`은 값의 `undefined`도 허용해 모델에 전달되는 JSON Schema에 nullable 값으로 나타난다.
- Effect의 `Result`는 `Failure`/`Success`로 판별한다. 서비스 밖의 SDK 콜백에서 Effect를 실행할 때는 현재 컨텍스트를 전달하는 `Effect.runPromiseWith`를 쓴다.

### Effect 오류와 내부 흐름 (2026-09-24)

- 에이전트 내부 흐름은 `Effect.gen`과 서비스의 Effect를 직접 조합한다. 이미 Effect인 작업을 Promise로 실행했다가 다시 Effect로 감싸지 않는다. 외부 SDK, 파일 시스템, 영속 저장소처럼 실제 Promise를 반환하는 경계에만 `Effect.tryPromise`를 둔다.
- 예상 가능한 실패는 작업과 원인을 가진 tagged error로 오류 채널에 넣는다. 입력 거절은 별도 도메인 오류로 표현한다. 불변식 위반은 defect로 남기고, 중단은 실패 복구가 소비하지 않도록 전파한다. 비밀 가리기 실패는 원문을 통과시키지 않는다.
- 실행 기준 버전은 Effect v4 RC다. 예상 가능한 실패는 tagged error를 `yield*`하여 오류 채널에 유지하고, 호출 경계에서 HTTP 상태와 오류 코드로 변환한다.
- `@effect/tsgo` 0.45.0의 Effect 언어 서비스를 memory-agent와 앱 타입 검사에 연결한다. 설치 시 TypeScript Go 패치를 적용하고 Effect 오류·경고는 타입 검사 실패로 취급하며 제안은 보고만 한다.
- 비동기 작업의 순서와 완료는 Effect semaphore, Deferred, Queue와 scoped fiber로 표현한다. `Map`은 세션·연결 같은 키로 현재 자원을 찾을 때, `Set`은 순수 멤버십 또는 구독자 목록에 쓴다. 같은 상태를 Map과 Set에 나눠 보관하지 않고, registry 항목은 작업 완료·중단·설정 변경 시 회수한다.
- 병렬 작업의 실행 중·재요청 플래그를 AgentChat의 서비스 전역 Map·Set에 보관하지 않는다. 완료 알림은 Effect Queue와 세션별 직렬화로 처리하고, 취소 뒤 자동 재개 금지는 Work Trace의 `parent_notification_holds`에 영속화한다. 다음 명시적 사용자 턴이 실행 권한을 얻으면 hold를 지운다.
- 압축이 필요한 도구 결과는 `toolCallId`로 단건 조회한다. 세션의 모든 결과 ID를 Map으로 만들어 다른 함수에 넘기지 않는다. SQLite는 `(session_id, toolCallId, seq)` 부분 인덱스로 첫 결과를 찾는다.
- 수명과 실패가 있는 서버 서비스는 생성 함수와 Effect 서비스로 구성한다. plain class는 SDK 어댑터, tagged error, `Context.Tag`처럼 상속이나 런타임 식별성이 필요한 경계에 한정한다. OAuth의 Promise 반환 계약과 셸 종료 안전망은 `docs/effect-audit-2026-09-24.md`의 수명 스펙을 정한 뒤 scoped Effect로 옮긴다.
- 상수 조회와 호출 안에서 끝나는 임시 인덱스에는 Map을 사용할 수 있다. 재시작 뒤에도 필요한 판단은 Work Trace나 DB에 저장한다. 실행 중 fiber와 취소는 Effect scope가 소유하며, 같은 실행을 여러 서비스 Map에 중복 기록하지 않는다. 창 lease는 현재 창의 짧은 점유 신호이며 작업 재개 상태로 취급하지 않는다.
- 기억 승격의 빈 문구, 현재 사용자 승인 누락, 채택되지 않은 claim·근거는 `MemoryPromotionRejected`의 reason으로 실패시킨다. 호출자는 이를 Effect 오류 채널에서 처리한다. 저장 뒤 후보가 없거나 외래 키가 어긋난 경우는 저장소 불변식 위반으로 둔다.

### Effect v4 오류 계약과 테스트 도구 (2026-09-25)

- 사용자에게 복구 방법을 제시할 수 있는 provider 실패에는 `Effect.orDie`를 쓰지 않는다. `ProviderUnavailable`은 HTTP 503 `provider_unavailable`로, 인증 상태 조회 실패는 HTTP 503 `provider_auth_unavailable`로 바꾸고 채팅 UI까지 오류 코드를 보존한다. 존재하지 않는 프로젝트는 HTTP 404로 반환한다.
- 워크플로 규칙의 벡터는 Effect Cache가 요청 중복과 만료를 관리한다. 동일 규칙 조회를 공유하고 실패는 보관하지 않는다. 함수 안에서 끝나는 임시 Map은 조회 인덱스로 허용한다.
- 외부 계약의 숫자는 `Schema.Finite`로 검증해 `NaN`과 무한대를 거부한다. 실제 `unknown` 경계에서는 `decodeUnknownEffect`를 사용하고, 이미 타입이 정해진 값은 해당 타입의 디코더를 사용한다.
- Vite Plus 1.0.0-rc.0과 Vitest 5.0.1로 올리고 `@effect/vitest@4.0.0-rc.117`을 도입한다. Vitest를 workspace override로 고정하고 Node 타입 버전을 통일해 `@effect/vitest`와 Vite Plus가 같은 실행기 인스턴스를 사용하게 한다. 서비스 layer를 공유하는 테스트부터 `layer`와 `it.effect`로 옮긴다. SDK·브라우저 Promise 경계는 일반 Vitest 테스트를 유지할 수 있다.

### Effect v4 정식판 사용 (2026-10-02)

- 이미 이전된 v4 RC.117에서 정식판으로 올린다. `effect`와 `@effect/vitest`는 동일한 `4.0.0`으로 고정하고 catalog와 lockfile을 함께 갱신한다. 별도 버전 체계의 타입 검사 도구 `@effect/tsgo`는 `0.45.0`을 유지한다.
- 채팅의 권한 검토 거부 메시지를 판별하는 문자열 검증은 정식 API `Schema.isStartingWith`를 사용한다. 기존 RC 이름을 복원하는 호환 계층은 추가하지 않는다.
- 병렬 작업의 현재 소스를 복사한 격리 검증본에서 전체 타입 검사, `vp check`, 메모리 테스트 764개(2개 건너뜀), 앱 서버·채팅 관련 테스트 39개, React Router 프로덕션 빌드와 서버 번들이 통과했다. 최초 병렬 검증의 Goal worker 테스트 제한 시간 초과는 전체 메모리 테스트 재실행에서 발생하지 않았다.
- 의존성 설치는 실행 중인 개발 백엔드 재시작과 분리한다. 현재 백엔드는 기존 번들을 계속 사용하며 정식판 백엔드는 병렬 Goal 작업이 끝난 뒤 다음 빌드·재시작부터 적용한다.
- 적용 후 원본 재검증 시 병렬 에이전트가 검증본 생성 이후 수정한 `packages/memory-agent/src/agent/full-loop-execution.ts`와 `packages/memory-agent/tests/full-loop-execution.test.ts`에서 타입·포맷 오류가 관측됐다. 이 파일은 업그레이드 변경에 포함하지 않으며 격리 검증 결과와 원본의 진행 중 상태를 구분한다. 설치 전후 health의 backend build ID·runtime instance ID와 기존 running run ID는 동일했다.

#### 원본 후속 검증 (2026-10-03)

- 원본 설치 상태에서도 `effect`와 `@effect/vitest`가 모두 `4.0.0`이며, 앞서 관측된 병렬 작업 파일의 타입·포맷 오류가 해소됐다. 전체 `vp run -r typecheck`와 `vp check`가 통과했다.
- 원본에서 `vp run --no-cache agent#bundle`로 네이티브·메모리 패키지·앱·서버 번들을 다시 빌드했다. 새 서버 번들은 `--dev-backend --no-open`과 격리된 임시 저장소로 기동해 health의 ready 응답, runtime instance ID와 해당 child의 PID·port·저장소 lock 일치를 확인하고 종료했다. 사용자 프로젝트·모델·keychain 요청은 수행하지 않았다.
- 빌드·lint·테스트 동시 실행에서는 worker·SDK 복사 테스트의 제한 시간 초과와 후속 정리 오류가 관측됐다. 테스트 코드를 변경하거나 제한 시간을 늘리지 않고 단독 재실행했다. 원본 메모리 전체 112개 파일의 766개 테스트 통과·2개 건너뜀, 앱 서버·채팅 관련 13개 파일의 40개 테스트 통과를 확인했다. 테스트별 프로세스 격리는 유지했다.
- 원본 5173 서버는 재검증 시작 시 이미 정지 상태였다. 사용자 저장소에서 Goal을 재개하거나 실제 서버를 자동 기동하지 않았으며, 다음 앱 실행은 새 정식판 번들을 사용한다.

### Map·Set 응답 대기와 상태 소유권 정리 (2026-10-06)

- 화면의 서버 메시지·큐 배열은 배열에서 직접 대조한다. 구독자 목록과 현재 창의 요청 직렬화는 서버 응답을 복제하는 인덱스와 구분한다.
- import·embedding·Kiwi·redaction worker의 요청 ID 레지스트리는 `Ref<HashMap>` 상태로 `Deferred`를 연결하며, 정상 응답·전송 실패·취소 때 등록을 회수한다. 연결 종료나 잘못된 응답은 남은 대기자를 끝낸다. Kiwi 워밍업은 서비스 scope가 소유한다.
- 하위 에이전트의 도구 진행, RPC의 `Ref<HashMap>` 응답 대기·취소 상관관계, OAuth 실행 점유·삭제 및 로그인 진행·결과는 각각 하나의 태그 상태 레지스트리가 소유한다. Goal 실행 권한은 run ID별 capability 하나로 보관하며 영속 dispatch gate와 재실행 금지는 유지한다.
- SDK가 Promise 결과를 순서대로 소비하는 경계의 임시 결과 캐시는 실행 fiber 레지스트리와 구분한다. 병렬 읽기 결과는 SDK 소비 시 삭제하고 취소 시 남은 결과를 회수한다. 정상 종료 시 캐시의 수명은 해당 SDK 실행으로 한정하며, worker의 완료 권한 계약을 바꾸는 종료 hook은 추가하지 않는다. Node 네이티브 worker의 독립 RPC 클라이언트는 현재 로딩·생성 코드 계약을 유지한다.
- 전체 생성식 목록과 유지 근거는 `docs/map-set-audit-2026-10-06.md`에 기록한다. 이 목록은 저장소 코드의 스냅샷이며 의존성·빌드 산출물·스킬 예제는 포함하지 않는다.

#### Effect 진단의 native 경계와 시간·대기 수명 (2026-10-06)

- 새 Effect 진단은 memory-agent와 앱에서 오류·경고까지 검사하고 severity를 유지한다. Vitest·React/query·Node/SDK의 native 계약 및 동기 DTO/SQLite codec, 고정 인자 application API에는 범위를 제한한 진단 예외와 이유를 코드에 남긴다. React UI에는 앱 AGENTS.md의 Effect 적용 제외 기준을 따른다.
- owner의 일회성 요청 대기는 Deferred와 Ref<HashMap>으로, stream producer/consumer 전달은 Queue로 관리한다. RcMap은 공유 scoped resource 획득·반납에 사용한다. 고정된 worker 자산은 세 개의 독립 모듈과 SDK만 복제하므로, native RPC adapter는 외부 Effect 런타임을 가져오지 않고 MessagePort 경계의 Promise 계약을 유지한다. 응답 상관관계는 숫자 ID별 객체로 보관한다.
- Effect 내부 시간은 Clock/DateTime을 사용하고, SDK 동기 callback은 소유자의 Clock을 캡처한다. 해석·센서의 deadline과 HTTP body 취소는 Scope/timeout에 묶고 RRSI 주기 검사는 Schedule/scoped fibers로 관리한다.

### native Map 예외 재검토 (2026-10-06)

- 지역 인덱스·상수·테스트·Node 경계만으로 native Map을 허용했던 1차 판단을 수정한다. 내부 갱신 인덱스는 MutableHashMap, 상수는 HashMap, 재사용 encoder는 Effect Cache로 관리한다. 실제 SDK 승인 데이터와 wire codec 및 해당 계약의 테스트에만 native Map을 남긴다.
- 동일 키 작업의 직렬화는 RcMap에서 Semaphore를 공유한다. 대기 작업도 획득 scope를 유지하고 성공·실패·취소 시 반납한다. 서비스는 상위 scope, 브라우저 lease 직렬화는 ManagedRuntime이 소유하며 HMR 종료 시 dispose한다.
- RRSI worker 응답 대기는 Ref<HashMap>과 Deferred로 관리한다. 고정된 worker의 독립 RPC 클라이언트는 숫자 요청 ID별 객체를 사용하며 native Promise·MessagePort 및 자산 복제 계약을 유지한다.

### 설정 실패와 제보 요청의 Effect 경계 (2026-10-07)

- 설정 파일의 읽기·쓰기 및 검증 실패는 `GlobalConfigFailed` 실패 채널로 전파한다. 저장소 어댑터의 `mapError`는 예상된 실패만 변환하며 결함과 취소는 보존한다. 설정 읽기 실패를 모델 미지원으로 분류하지 않는다.
- 제보 응답은 서버·클라이언트가 공유하는 스키마로 검증한다. 실패 응답의 비공개 본문은 표시하지 않고, 화면의 세션·증거·상세 요청은 소유 fiber의 Scope가 취소를 관리한다.
- React API 오류도 태그와 스키마를 가지며 `Schema.is`로 판별한다. 네트워크·JSON·스키마 검증 실패는 typed failure로 처리하고, Effect 내부의 일반 `Error` throw로 예상된 실패를 만들지 않는다.

### archive 설치의 Effect 서비스와 호스트 경계 (2026-10-07)

- archive 검증·설치 순서는 `ArchiveInstaller`, 다운로드·해시·파일·tar 실행은 주입 가능한 `ArchiveHost`로 분리한다. 구현 의존성은 Layer 구성에서 해결하며 도메인 서비스 메서드에는 호스트 요구사항을 누출하지 않는다.
- 예상 실패는 `ArchiveInstallFailed`와 태그가 있는 reason으로 전파한다. native Promise 진입점에서만 기존 결과 형식으로 변환하며 Effect 호출자는 자기 runtime과 취소 계약을 유지한다.
- 임시 디렉터리는 `acquireUseRelease`가 정상 완료·실패·중단 시 반납한다. tar 중단은 프로세스를 종료하고 close를 기다린 뒤 디렉터리를 정리한다. 정리 실패도 typed error 채널에 남긴다.
- unstable API 진단과 native artifact의 의존성 제한은 유지한다. 서비스로 감싸는 것만으로 어댑터 경고가 해결됐다고 간주하지 않으며, 남은 Node·fetch 경고는 별도로 추적한다.

### Node 플랫폼 서비스와 native factory 호스트 의존성 (2026-10-07)

- archive와 프로젝트 등록의 파일·경로·해시·UUID 작업은 `FileSystem`, `Path`, `Crypto` 서비스로 합성하고 Node 구현은 `@effect/platform-node` Layer에서 제공한다. 서비스 구성 시 의존성을 캡처하며 내부에서 별도의 runtime을 만들지 않는다.
- 프로젝트 경로 부재와 권한·stat·UUID 실패를 구분하고 후자는 `ProjectHostFailed` 실패 채널에 남긴다. symlink의 실제 경로 해석과 저장소 겹침 거부는 유지한다.
- 파일 삭제 재시도는 기존 errno 목록·횟수·지연을 Schedule로 유지한다. 취소할 수 없는 단일 Node 파일 작업은 완료를 기다린 뒤 staging을 해제하되 재시도 사이의 대기는 중단할 수 있다.
- native factory의 명시적 호스트 패키지 목록에 기존 의존성인 `@effect/platform-node`를 추가한다. 외부 패키지 전부를 허용하지 않으며, 빌드와 소스 제거 후 새 프로세스 실행으로 호스트 해석을 검증한다.
- `O_NOFOLLOW`와 동기 transaction fence처럼 설치된 플랫폼 API로 동일하게 표현할 수 없는 보호 계약은 그대로 유지한다. 프로세스·HTTP의 unstable API 정책과 진단 설정은 이 변경에서 낮추지 않는다.

### Effect 4 컬렉션의 키 동등성과 AST 방문 추적 (2026-10-07)

- Set/Map 전환은 API 치환에 앞서 키의 동등성·불변성 계약을 확인한다. Effect 4의 구조 해싱을 AST·scope·변경 가능한 SDK 객체에 적용하지 않고 안정적인 도메인 ID를 우선 사용한다. 외부 객체를 `byReferenceUnsafe`로 전역 표시하지 않으며, 조회마다 새 `byReference` 프록시를 만들지 않는다.
- 린트의 변수·타입 별칭 방문 집합은 한 Program 안의 선언 시작 위치를 키로 쓴다. 이름이 같은 내부 선언을 구분하고 순환 추적을 유지하면서, 부모·scope로 연결된 AST 전체를 해싱하지 않는다. 파일 간 집합으로 확장할 경우 파일 ID도 키에 포함해야 한다.
- AgentChat이 소유한 SDK Worker는 불변 `runId`로 등록·제거하고 Worker와 lease 해제 콜백은 값으로 보관한다. 종료로 변경되는 Worker 내부 상태가 정리 키에 영향을 주지 않는다.
- 문자열·숫자 ID 기반 컬렉션과 함수 참조의 방문·리스너 컬렉션은 별도로 판단한다. 객체를 값으로 보관하는 Map은 객체 키의 구조 해싱 문제에 해당하지 않는다.

### 실행 플래그의 ConfigProvider 주입 (2026-10-07)

- Goal worker와 native artifact 활성화 플래그는 호출 컨텍스트의 ConfigProvider로 읽는다. 기본 제공자는 환경변수를 사용하고 누락된 플래그는 기존대로 비활성화한다.
- worker 경계 테스트는 ConfigProvider Layer에 플래그를 주입한다. 프로세스 전역 환경변수를 변경하지 않고도 실제 워커의 입장·최종화·재열기 계약을 검증한다.

### Effect 4 strict async와 SDK 경계 (2026-10-08)

- 앱과 memory-agent의 `asyncFunction` 진단은 error로 유지한다. 도메인의 반복·대기·병렬 처리·해제는 Effect와 Stream에서 계산하며, Promise 및 AsyncGenerator는 실제 SDK·React·Node 호출 계약에 연결하는 경계에서만 제공한다. `@effect-diagnostics` 억제 주석으로 예외를 만들지 않는다.
- Promise 경계는 실제 네이티브 작업의 rejection을 Cause.UnknownError로 받아 원래 원인으로 반환한다. SDK에 넘기는 기존 AbortSignal의 참조, 실제 SDK 종료를 기다리는 해제 순서와 서비스 Scope 소유권을 유지한다. AsyncGenerator의 return은 진행 중인 pull을 중단하고 자원 해제 완료를 기다린다.
- HashSet·HashMap·FiberMap의 키는 안정적인 문자열·숫자 ID를 사용한다. AST와 변경 가능한 SDK 객체의 참조 동일성이 필요한 곳은 경계의 WeakMap으로 ID를 발급하고 객체는 값으로 보관한다. 외부 객체의 전역 동등성 계약을 변경하지 않는다.
- 고정 Goal worker는 Effect 4의 실행용 dist JavaScript, 전체 런타임 의존성 그래프와 native-effect/native-stream 보조 파일까지 자신의 불변 스냅샷에서 읽는다. Effect 원본·선언·source map은 실행되지 않으므로 Goal마다 복제하지 않는다. 새 캡처의 경쟁 감지, 저장된 해시 검증, cold adoption과 자동 재실행 금지는 유지한다. 실행 파일에도 동일한 agent/runtime 경로와 Effect 패키지를 포함한다.
- 현재 작업 트리에서 AST async 선언과 소스의 억제 주석은 0개다. `vp check` 및 전체 회귀 테스트 221개 파일·1300개 테스트와 브라우저 테스트 4개가 통과했다. native TypeScript의 error 진단은 0개지만 warning 523개로 `vp run typecheck`의 종료 코드는 1이다. warning을 숨기거나 검사를 통과했다고 보고하지 않는다. 실제 유료 모델·Docker 평가는 실행하지 않았다.

- native artifact 서비스 초기화는 소스 패키지의 빌드 경로를 조회하지 않는다. 실제 새 빌드 요청에서만 경로를 확인하고 실패를 NativeRegistrationError로 전달한다. 저장된 artifact를 사용하는 실행 파일의 시작은 소스 checkout을 요구하지 않는다. 이 변경 후 관련 테스트 14개와 독립 실행 파일 스모크 검증 12개가 통과했다.

### Effect 패치 정렬과 API 안정성 진단 (2026-10-11)

- 사용자 확인에 따라 공식 Effect RPC·Workflow·SQL 구현을 유지하며 app와 memory-agent의 `unstableApiUsage`만 off로 설정한다. 일반 타입 오류, 오류·취소·Scope 계약 검사를 유지하며 안정성 경고 때문에 실행 프로토콜을 자체 재구현하지 않는다.
- 공개 registry의 Effect latest는 4.0.2였다. platform-node/vitest latest 4.0.3은 아직 게시되지 않은 effect 4.0.3을 peer로 요구하여 적용하지 않고, 실제 설치 가능한 effect/platform-node/vitest 4.0.2 조합을 정확한 버전으로 고정한다. 다른 사용자 의존성 변경은 유지한다.
- 카탈로그의 최초 호출자 소유권을 유지한다. 대기자의 취소는 소유자 요청을 중단하지 않고, 소유자의 취소는 해당 요청의 AbortSignal과 현재 대기자에게 전달한다. Effect 4.0.2의 공유 cache 조회 수명에 의존하는 대신 Deferred·Ref·Semaphore와 짧은 uninterruptible admission/cleanup으로 이 계약을 표현한다. 실패·중단은 즉시 재시도 가능하고 성공 TTL은 30초로 유지한다.

### 공식 Effect 서비스와 DB Migrator의 적용 (2026-10-11)

- unstable 진단만 끄고 일반 경고는 실제 API·타입·자원 소유권을 고친다. 경고를 종료 코드에서 제외하는 옵션이나 일반 진단 억제는 추가하지 않는다. 공식 RPC·Workflow·SQL을 자체 구현으로 교체하지 않는다.
- DB Migrator는 기존 DatabaseSync 연결과 user_version을 유지한다. BEGIN IMMEDIATE 뒤 cursor를 읽고, legacy 이력 최초 채택·pending SQL·metadata·user_version·FK/행 보존 검증을 atomic commit/rollback한다. 기존 metadata 불일치는 초기화로 덮어쓰지 않고 거부한다.
- 일반 HTTP/프로세스/파일 작업과 타이머는 공식 서비스·Scope/Fiber로 소유한다. 동기 SQLite fence와 SDK/native adapter에 남은 경계는 보존 계약과 전환 조건을 개별 기록하며, API가 없다는 포괄적 판단으로 억제하지 않는다.
- full-loop worker는 Effect 포함 self-contained JS bundle이며 native.mjs는 owner의 Effect/TanStack/Node platform 서비스를 공유한다. 배포 runtime의 dependency 수집에 external Node platform을 포함한다. Windows 패키징은 CI에서 검증한다.
- 구현·잔여 항목·검증은 [Effect 경고 전환 기록](effect-warning-remediation-2026-10-11.md)에 기록한다.

### 동기 경계의 실제 비동기 서비스 이행 (2026-10-11)

- MCP·외부 ACP 설정 읽기와 신뢰/도구 조회, Skills catalog/read, CLI 폴더 검사 및 host 실행 파일 검사는 공식 FileSystem Effect를 반환하며 호출부도 함께 실행한다. 공개 채팅 handle에는 생성 시 캡처한 플랫폼 Context를 제공해 requirement 증가를 막는다.
- 외부 ACP 프로세스와 SDK stream은 Scope·ChildProcessSpawner·NodeStream·NodeSink가 관리한다. Windows 명령의 literal 인자·npm shim escaping·shebang flags를 보존한다.
- dev owner lock은 공식 FileSystem과 Scope로 획득/해제하며 정상 종료는 runtime dispose → lock release → process exit 순서다. stale PID lock 회수와 강제 종료 후 복구는 유지한다.
- Goal asset 일반 생성·publication·adopt·dispose는 FileSystem Effect와 Semaphore로 관리한다. async 검증이 끝난 뒤 owner가 여전히 살아 있는지 DB pin 기록 직전 다시 확인한다. Worker 생성 직전의 동기 파일 fence와 lease release는 유지한다.
- 공식 API에 없는 파일 보안·서명·프로세스 종료 정보 및 공식 Workflow type-erased 경계는 변경하지 않았고 추가 진단 억제도 적용하지 않았다. 해당 범위의 추가 결정은 [후속 기록](effect-warning-remediation-2026-10-11.md)에 있다.

#### 2026-10-11 — Activity의 encoded 결과 저장

공식 Activity.executeEncoded가 이미 적용한 success/error codec을 owner Workflow 저장 경계에서 다시 적용하지 않는다. encoded Exit 모양만 저장·복구하고 공식 WorkflowEngine.makeUnsafe가 concrete schema를 한 번 디코딩한다. FiniteFromString 회귀로 중복 인코딩 오류를 재현하고 수정했다. 기존 identity codec의 저장 형식과 schema 49는 유지한다. PR #8900의 noFollow/positional read는 4.0.3 GitHub 릴리스에 포함됐지만 effect 4.0.3의 npm 배포가 확인되지 않아 버전 혼합이나 타입 패치를 하지 않았다. 진단 예외는 승인되지 않았으므로 보류한다.

#### 2026-10-11 — 공식 Effect preview 및 제한된 파일 API 전환

사용자의 preview 설치 요청에 따라 effect, platform-node, platform-node-shared, vitest를 공식 main CI가 배포한 동일 커밋 `844a77b18c03b4faa386cf04bf94908d3d37abc7`의 pkg.pr.new URL로 고정한다. 네 패키지 모두 4.0.3이며 overrides로 간접 의존성도 동일 커밋을 사용한다. 공급망 정책의 영구 예외는 추가하지 않는다.

일반 bounded 파일 읽기는 공식 scoped FileSystem.open의 noFollow와 positional read를 사용한다. checkLeaf는 열린 handle의 regular-file 및 단일 hard-link 조건을 검사하며 metadata가 없으면 거부한다. Windows 등 noFollow 미지원 플랫폼은 공식 BadArgument로 안전하게 실패한다. 편집 충돌 검사에는 nanosecond fstat 및 동일 FD가 필요하고 공식 File.Info는 이를 노출하지 않으므로 해당 native 경계는 유지한다. UUID 호출부는 preview의 함수 API로 맞춘다. Workflow unknown/any 경고 및 기존 native 경계 진단을 추가로 억제하지 않는다.

#### 2026-10-11 — Windows 정상 파일 읽기 회귀 수정

앞선 모든 OS에 noFollow를 적용한 결정은 Windows의 정상 파일 읽기까지 거부하는 회귀를 만들었으므로 수정한다. macOS/Linux는 공식 FileSystem noFollow 및 positional read를 유지한다. Windows는 명시적 플랫폼 분기로 기존 native FileHandle의 positional read, fstat, close 오류 계약을 유지한다. 열린 handle의 checkLeaf regular-file/hard-link 검사와 caller의 디렉터리/leaf 검증도 유지하며, Windows helper 자체에서도 open 전에 lstat로 관찰된 symlink를 거부한다. 이 검사는 링크 교체 경쟁을 원자적으로 차단하지 않으며 기존 Windows에도 POSIX O_NOFOLLOW 보장은 없었다. Skills에서 허용하던 일반 hard-linked 파일은 checkLeaf=false일 때 계속 허용한다. 테스트는 Context.Reference로 Windows 분기를 주입하여 host OS 전역 변경 없이 검증한다. 실제 Windows 권한 및 파일 시스템 검증은 별도 CI가 필요하다.

### 백엔드 런타임의 명시적 설정과 소유권 (2026-10-11)

- 개발 backend는 고정 번들로 실행하며 UI만 HMR을 사용한다. `contextGeneractiveAgent`와 `contextGeneractiveBackendCleanup` 전역 변수 대신 서버 build의 entry가 동일한 agent runtime의 설정과 dispose를 제공한다. CLI는 첫 서비스 획득 전에 storage/runtime 경로를 설정한다.
- backend Scope는 agent dispose 뒤 storage lock을 해제한다. signal과 beforeExit listener도 해당 Scope에서 제거하며 startup 실패에도 같은 정리 경로를 사용한다.
- runtime 경로는 workerData의 별도 metadata로 전달한다. 기존 worker payload와 SDK 환경은 유지하며 process.env를 변경하지 않는다. checkout의 명시적 null 경로와 미설정 시 기존 환경 변수 fallback을 구분한다.
- `memory-agent/runtime-resources`는 workspace 내부 TypeScript 진입점이다. types/development/import/default 조건은 같은 source를 가리키며 기존 exports:false 패키지 빌드 정책을 유지한다. 앱 서버·실행 파일 빌드는 이를 번들에 포함한다.
- 새 React Router entry는 Web Stream으로 HEAD, shell/all-ready, 렌더 오류, 요청 취소와 렌더 deadline을 유지한다. 격리 Vite 개발조건에서 실제 세션 페이지 SSR을 검증하며 운영 DB와 모델을 사용하지 않는다.

### EFX12 typecheck gate의 남은 native 경계 (2026-10-12)

- 고칠 수 있는 진단은 실제 코드로 고친다. 다인자 테스트 헬퍼는 `Function.dual`로 pipeable 오버로드를 주고, Effect를 돌려주는 헬퍼는 `Effect.fnUntraced`로 쓴다. 서비스 key는 `deterministicKeys`가 요구하는 파일 기준 이름을 쓴다. 앱 서버 테스트는 삭제된 Promise `testRuntime` 대신 `TestEnv`/`testAgent`를 쓴다.
- O_NOFOLLOW·같은 FD의 정밀 stat·동기 SQLite/Worker fence, Ed25519 서명, 상수시간 비교, 증분 SHA-256, 동기 process-tree 종료, NodeHttpServer loopback factory·React Router http bridge, POSIX glob, 공식 Workflow encoded 경계의 any/unknown 25곳은 설치된 Effect 4.0.3 preview에 대체 API가 없다. 진단 억제, severity 하향, exit-code 제외, 개별 예외를 추가하지 않고 보안·동기 fence 계약도 바꾸지 않는다. 따라서 `vp run typecheck`는 이 경고로 exit 1이며 EFX12-2는 '차단 일부'로 남긴다. 위치와 필요한 기능은 [EFX11–12 검증](efx11-12-verification.md)과 [Effect 경고 전환 기록](effect-warning-remediation-2026-10-11.md)에 두고, Effect·드라이버 업그레이드 때 다시 검토한다.

### 비동기 lstat와 Workflow 타입 보존 (2026-10-15)

- 현재 고정된 Effect 4.0.3 preview 커밋은 유지하고, `effect`의 FileSystem 계약·makeNoop와 `@effect/platform-node-shared`의 Node 구현에 `lstat`를 pnpm patch로 추가한다. 소스·실행 JS·타입 선언을 함께 패치하며 기존 stat의 effectify, PlatformError, bigint 메타데이터 변환을 재사용한다.
- 프로젝트·외부 경로 및 shell 작업 디렉터리 검사를 Result와 lstatSync에서 Effect로 전환한다. 각 경로 구성요소의 심볼릭 링크 거부, 하드 링크 거부, device/inode 기반 범위 검사를 유지한다. inode를 표현할 수 없으면 허용하지 않는다. 없는 경로만 부모 경로로 정규화하며 권한·I/O 실패는 PlatformError로 전파한다. 이 검사는 동시 디렉터리 교체를 막는 OS sandbox가 아니다.
- 스킬·워크플로 규칙·AGENTS 목록에서 readLink+stat 우회를 제거한다. 파일 열기의 no-follow, 동일 FD 검사와 SQLite 등록 시점의 동기 검증은 유지한다. 동기 설정 팩토리의 기존 canonicalPath는 별도로 남는다.
- Workflow 등록 콜백은 성공·오류 타입을 제네릭으로 유지하고 Workflow.intoResult가 실패를 결과로 옮긴 뒤 이종 등록 목록에 저장한다. Activity 실행도 성공·오류·서비스 타입을 제네릭으로 전달한다. any 캐스팅이나 오류의 defect 변환으로 경고를 피하지 않는다. 기존 interruption·suspension·보상 동작은 intoResult가 계속 담당한다.
- pnpm 12.4.1에서는 URL 의존성 패치가 lockfile에 기록되고 설치가 성공해도 실제 파일에 반영되지 않았다. 동일 패치의 실제 적용을 확인한 12.13.0으로 마이너 업데이트한다. 패치는 4.0.3에만 지정한다. 의존성 버전·URL·integrity는 유지하고 blockExoticSubdeps 기본값을 끄는 설정은 저장하지 않는다. 패치 등록 시 기존 URL 그래프의 lockfile 생성은 일회성 설정으로 수행했고, 일반 frozen 설치는 기본 보안 설정으로 검증한다.
- 패치 제거 조건은 설치한 Effect가 같은 no-follow lstat 계약을 제공하고, 파일·디렉터리·정상 및 dangling 링크·NotFound·makeNoop 회귀 테스트가 통과하는 것이다. 오류·경고 severity와 검사 종료 기준은 유지한다. 남은 native I/O 경고는 별도 기능 공백으로 보고한다.

### node 내장 fs 경계의 FileSystem 이행 (2026-10-17)

- `nodeBuiltinImport`가 warning이라 검사가 통과하면서 `Effect.try`·`Effect.sync`로 감싼 node fs 호출이 계속 늘었다. 대응 API가 있으면 쓰고, 없으면 진단을 끄지 않고 패치나 모듈로 기능을 채운다.
- 같은 pnpm patch에 `FileSystem.openDirectory(path): Effect<Directory, PlatformError, Scope>`와 `File.Info.mtimeNs`·`ctimeNs`(`Option<bigint>`)를 추가한다. 디렉터리 항목은 링크를 따라가지 않은 종류를 함께 돌려주고, 핸들은 Scope가 닫는다. 나노초 시각은 이미 bigint로 읽는 stat에서 그대로 옮긴다.
- 디렉터리 순회, 텍스트 파일 읽기·생성·교체·페이지 읽기, 샌드박스 임시 폴더, native artifact 읽기를 FileSystem으로 옮긴다. 생성·교체·페이지 읽기의 no-follow는 POSIX에서만 켠다. 이전에도 Windows에는 O_NOFOLLOW가 없었다. 교체는 임시 파일 핸들을 자체 Scope로 닫고, 쓰기·검사·교체 중 어디서 실패해도 임시 파일을 지운다.
- 동기 `canonicalPath`를 없애고 호출부를 `canonicalPathEffect`로 옮긴다. 공급자 도구 정책은 작업공간 루트를 검증할 때 정규화하고, 실패하면 `workspace_root_unavailable`로 거부한다.
- POSIX glob은 Node `path.matchesGlob`이 쓰는 minimatch를 같은 옵션으로 직접 쓴다.
- 동기 fence 두 곳을 Effect 경계로 옮기며, 2026-10-12의 "동기 fence 계약을 바꾸지 않는다"를 대체한다. Goal worker 자산은 `use`가 registry lock 안에서 검증하고 lease를 잡는 Effect가 되고, Worker 생성 직전 `acquireWorkerLease`로 실행된다. Worker를 만들지 못하면 scope finalizer가 lease를 놓는다. native artifact 등록은 SQLite `atomic` 직전에 출처와 바이트를 한 번 검증한다. 대상 경로는 owner 저장소의 content-addressed 경로라 transaction 안의 재검증은 두지 않는다.
- 같은 패치에 `FileSystem.statDescriptor`, `ChildProcess`의 `windowsVerbatimArguments`, `ChildProcessHandle.exitStatus`(`Exited`·`Signaled` 태그)를 추가하고, `@effect/platform-node`에 `NodeHttpServer.createServer`를 노출한다. 셸 명령은 `ChildProcess`로 실행하며 process group 종료와 SIGKILL 유예는 spawner가 맡는다. 종료 시 동기 안전망은 handle의 kill을 `runForkWith`로 시작한다. leader가 끝나고 그룹도 없어 kill이 실패하면 이미 멈춘 것으로 본다. `stopProcessTree`는 없앤다.
- node 내장 import가 남지 않아 memory-agent와 agent 앱의 `nodeBuiltinImport`를 error로 올린다. 이에 따라 2026-10-12에 차단으로 남긴 `vp run typecheck`가 exit 0으로 통과한다.
- 패치 hash를 다시 계산하려면 lockfile 해석이 필요하다. 사용자 결정에 따라 `blockExoticSubdeps: false`를 저장하며, 위 2026-10-15 결정의 "설정을 저장하지 않는다"를 대체한다. pnpm에는 패키지 단위 예외가 없으므로 Effect를 registry에서 받게 되면 되돌린다. 전체 재해석은 무관한 peer 해석(zod 등)을 바꾸므로, 이번 lockfile 변경은 patch hash와 minimatch 항목으로 한정했다.

### 의존성 상향 (2026-10-17)

- 의존성은 가능한 최신으로 올리고, 여러 패키지가 같이 쓰는 버전은 catalog로 모은다. Vite+ 1.3.0, `@effect/tsgo` 0.53.3, `@shadcn/lint` 0.2.1, React Router 8.4, sharp 0.35, undici 8, motion 14 등을 올렸다. `@effect/tsgo`는 0.48이 Oxlint 1.88을 지원하지 않아 함께 올린다.
- zod는 4.6.7 하나로 맞춘다. 성능이 개선된 버전이고, 전체 재해석 때 peer 해석이 zod 3으로 내려가는 일을 막으려고 루트 devDependency와 override `"zod@^4": "catalog:"`를 둔다. `@anthropic-ai/sandbox-runtime`은 자체 zod 3을 유지한다.
- TanStack AI는 0.61 계열에 둔다. 0.69는 ChatResult·adapter·MCP transport·모델 표 API가 크게 바뀌어 별도 단계에서 옮긴다. 그때까지 `@tanstack/ai-react`는 0.29.1로 고정한다. 0.29.5는 `@tanstack/ai-client` 0.37을 끌어온다.
- sharp 0.35의 CommonJS 타입은 `typeof import("sharp", { with: { "resolution-mode": "require" } })`로 읽는다.
- react-simplikit 0.3.3에도 SSR 수정이 없어 기존 패치를 `react-simplikit@0.3.3.patch`로 옮긴다.

## 인증·모델·공급자

### 인증과 모델 (2026-09-15)

> 대체됨: codex app-server 경로는 2026-09-19에 제거했다. 아래 "codex 런타임 제거" (2026-10-12 기록)를 본다. 이 절과 다른 절의 codex 관련 내용(`turn/steer`, `codexAgentLoop`, codex 샌드박스, 번들 skill 끄기, codex 받기)은 역사 기록이다.

- ChatGPT OAuth와 모델 호출은 codex app-server(JSON-RPC over stdio)로 한다. 토큰은 codex가 관리하고 앱은 읽지 않으며, API 키로 재사용하지 않는다. codex 설정, 로그인은 앱 전용 `<저장 루트>/codex`(CODEX_HOME)에 두어 사용자의 `~/.codex`와 섞지 않는다.
- codex는 사용자가 설치하지 않고, 사용자가 설치한 codex는 버전이 같아도 쓰지 않는다. 앱이 codex app-server의 실험 API(`dynamicTools`, `thread/inject_items`, `turn/steer`, code mode)에 기대고 사용자 codex는 스스로 업데이트되기 때문이다. 버전은 npm `@openai/codex` 0.154.0으로 고정한다.
  - 저장소 실행(개발, `vp run start`): 의존성으로 설치된 이 기기용 패키지의 `codex`와 code mode 호스트를 쓴다.
  - 실행 파일: codex를 넣지 않고, 처음 필요할 때 npm 레지스트리에서 이 기기용 tarball(darwin-arm64 116 MB)을 받아 lockfile의 sha512와 대조한 뒤 `<저장 루트>/runtime/codex-<버전>-<플랫폼>`에 푼다. 받는 동안 로그인 상태는 `installing`이고, 실패하면 `install_failed`로 알린 뒤 60초 뒤부터 다시 시도한다(2026-09-15). 시도마다 패키지 전체(윈도우 142 MB)를 다시 받으므로, 상태 조회가 짧은 간격으로 다시 받게 두지 않는다. 실패 이유(받기, 체크섬, 경로, 풀기와 그 오류)는 화면에 보이지 않고 앱을 실행한 창의 로그에만 남긴다. 넣으면 실행 파일이 약 420 MB가 되고 풀 때 디스크를 두 배로 써서다.
  - 대가: codex 프로세스 하나가 뜬다(대화 중 RSS 약 65-73 MB, code mode 호스트 약 5-12 MB).
  - 검토한 대안: 앱이 직접 OAuth 로그인하고 ChatGPT Codex 백엔드 Responses API를 부르는 방식(jcode). 설치물과 프로세스는 줄지만 Codex CLI 요청을 흉내 내는 비공개 경로이고, gpt-5.6 code mode 도구 호출, 스티어링, 긴 대화 압축, 토큰 갱신을 앱이 다시 만들어야 해서 택하지 않았다.
- 모델은 로그인 후 계정에서 쓸 수 있는 목록에서 사용자가 고른다. 없는 모델은 자동 대체하지 않고 오류.
- 모델 호출은 `CodexTextAdapter`(TanStack 어댑터)로 하고, 도구는 `dynamicTools`로 넘겨 `item/tool/call`을 TanStack 도구 실행으로 연결한다. code mode 전용 모델(gpt-5.6 계열)을 위해 `features.code_mode_host`를 끄지 않는다.
- 도구를 쓰는 codex `chat()`(대화, 서브에이전트)은 반복을 codex가 정한다(2026-09-15). 모델 단계가 `tool_calls`로 끝나는 동안 계속 반복하고(`codexAgentLoop`), 도구 결과는 다음 단계에서 기다리던 codex 턴으로 넘어간다.
  - TanStack 기본값(모델 단계 5번)에서는 순차 도구 호출 5번째 뒤에 run이 끝났다. 마지막 결과는 codex에 전달되지 않고 답변 없이 `completed`로 기록되었으며, codex 턴은 결과를 기다리며 남았다.
  - 도구 호출 횟수에는 상한을 두지 않는다(2026-09-15). run은 codex가 답을 마치거나, 사용자가 중지하거나, 실패할 때 끝난다. 긴 작업이 중간에 끊기지 않게 하기 위해서이고, 멈추는 수단은 중지 버튼(Esc)이다.
  - run이 끝나면(완료, 실패, 취소) 기다리던 codex 턴을 `turn/interrupt`한다(`codexRunMiddleware`). 승인 대기로 멈춘 run은 끝난 것이 아니므로 턴을 유지해 이어 간다.
- run마다 새 codex 스레드에 대화 전체를 넣을 때, 최근 사용자 턴 2개(답하는 턴 포함) 밖의 도구 출력은 앞 1,000자만 넣고 "생략됨, 필요하면 도구로 다시" 표시를 붙인다(2026-09-15). 그 턴들의 이미지는 "[image from an earlier message]" 글로 바꾼다. 도구 호출과 인자, 대화 글은 그대로다.
  - 이유: 기록 대부분이 도구 출력이다(이 기기의 가장 큰 대화 49,501자 중 96%). 파일 읽기(한 번 최대 16,000자)가 쌓이면 run마다 수십만 자를 다시 넣게 된다. 원문은 노드와 대화 화면에 그대로 남는다.
- codex 자체 샌드박스는 `read-only`, 승인은 `never`로 둔다. 그러나 codex가 모델에 넣는 권한 안내(`include_permissions_instructions`)와 환경 문맥(`include_environment_context`)은 끈다(2026-09-15). 두 문구가 "샌드박스는 읽기만 허용, 명령은 거절"과 codex 프로세스 폴더를 알려서, `auto` 모드에서도 모델이 파일을 바꿀 수 없다고 판단했기 때문이다. 앱 도구는 호스트에서 프로젝트의 권한 모드대로 실행되고, 그 규칙과 날짜, 시간대, run_shell 셸은 앱 안내문(`workspaceInstructions`)이 알려 준다.

### Anthropic 구독 모델 카탈로그 (2026-09-21)

- Anthropic 구독 OAuth 토큰으로 `/v1/models`를 호출하면 모델 추론 권한이 있어도 403이 반환된다. 모델 선택 UI는 이 API를 entitlement 근거로 사용하지 않는다.
- Claude 모델 목록은 앱이 이미 설치한 `@tanstack/ai-anthropic`의 `ANTHROPIC_MODELS` 메타데이터에서 만든다. 실제 계정 entitlement는 실행 요청의 provider 응답으로 검증하며, OpenAI 구독 모델은 기존 원격 카탈로그를 유지한다.
- 이 결정은 개발 서버 시작과 모델 선택 시 불필요한 403, 토큰 갱신, 재시도 왕복을 제거한다.
- 수정(2026-10-13): 구독 요청이 밝히는 Claude Code 버전(`User-Agent`, billing header의 `cc_version`)은 `claudeCodeVersion` 한 곳에서 관리한다. 모델마다 최소 Claude Code 버전이 있어(Opus 5.5는 2.1.280), 옛 버전을 밝히면 새 모델만 실패한다. 새 모델을 목록에 받을 때 이 값을 현재 Claude Code 릴리스로 올린다. (2026-12-22에 User-Agent는 위장을 그만두며 빠졌고, 이 값은 billing 블록에만 남는다. 아래 "Claude 구독 요청에서 Claude Code 위장 제거" 참고.)
- 수정(2026-10-13): Opus 5.5와 Fable 5.1은 thinking을 끌 수 없다(2026-12-22: Opus 5.6, Sonnet 5.6도 같다). 이 두 모델의 구독 요청에만 `thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } }`와 `thinking-binding-controls-2026-08-01` 베타를 보낸다. `display`가 없으면 빈 thinking이 오고, `block_binding`이 없으면 압축·모델 전환·system/도구 변경 뒤 옛 서명 thinking이 요청 전체를 거절시킨다. 요청 본문 정리 Schema가 모르는 필드를 지워 `output_config`(effort)가 전송되지 않던 문제도 함께 고쳤다.

### Provider 간 대화 전환 (2026-09-21)

- 같은 세션에서 OpenAI와 Anthropic 모델을 바꿀 수 있다. 저장된 대화는 provider 중립 `ModelMessage`를 원본으로 유지하고, 요청 직전에 대상 provider wire format으로 다시 만든다.
- Anthropic 요청은 빈 메시지를 제거하고 같은 역할의 연속 메시지를 한 턴으로 합친다. 특히 OpenAI의 병렬 tool call 뒤에 저장된 여러 tool result는 Anthropic이 요구하는 하나의 바로 다음 user 턴에 모은다.
- 다른 provider의 암호화 reasoning은 대상 provider에 전달하지 않는다. 화면에 보이는 대화와 tool 결과는 유지한다.

### OAuth 로그인 만료 (2026-09-21)

- 로그인 상태를 조회할 때 access token이 30초 안에 만료되면 refresh token으로 먼저 갱신한다. 일시적인 네트워크 오류나 서버 오류는 로그인 정보를 보존하지만, refresh가 400, 401, 403으로 거절되거나 유효한 토큰 응답을 돌려주지 않으면 저장된 로그인을 지우고 `signed-out`으로 바꾼다.
- 화면은 OpenAI와 Anthropic 로그인 상태를 60초마다 다시 확인한다. 앱을 계속 열어 둔 동안 자격 증명이 만료되어도 설정이나 새 요청을 기다리지 않고 상태와 모델 목록을 갱신한다.

### Windows OAuth 자격 증명 저장 (2026-09-26)

- 네이티브 Windows 키링에서 빈 항목이 타입 선언과 달리 `null`로 반환되는 경우도 로그인하지 않은 상태로 처리한다. `null`과 `undefined` 모두 빈 항목이며 저장소 오류가 아니다.
- Windows Credential Manager의 한 항목은 2,560바이트까지 저장할 수 있고, `@napi-rs/keyring`의 비밀번호는 UTF-16으로 저장된다. OpenAI의 access token, refresh token과 ID token을 묶은 JSON이 이 한도를 넘으므로 Windows에서는 base64로 인코딩한 값을 1,280자씩 OS 저장소의 별도 항목으로 나눈다.
- 모든 조각을 쓴 뒤 기존 `subscription-oauth` 항목에 세대 ID, 조각 수와 무결성 해시를 게시한다. 갱신 실패 시 기존 로그인은 유지하고, 갱신 성공과 로그아웃 시 이전 조각을 지운다. 기존 단일 JSON 항목도 그대로 읽는다. macOS와 Linux의 저장 형식은 유지하며 토큰을 파일에 저장하지 않는다.

### OAuth 콜백 연결 종료 (2026-09-30)

- 한 번만 사용하는 로컬 OAuth 콜백 응답에는 `Connection: close`를 보낸다. 응답 후 서버를 닫을 때 브라우저의 유휴 keep-alive 연결을 기다리지 않아 로그인 완료와 오류 보고가 지연되지 않는다.

### 로그아웃 후 OAuth 재로그인 (2026-10-02)

- 제공자 로그인 버튼은 기존 계정 삭제 여부와 관계없이 새 키체인 슬롯에서 인증을 시작한다. 인증과 자격 증명 확인이 끝난 뒤 계정 메타데이터를 등록하고, 선택된 계정이 없으면 새 계정을 선택한다.
- 이전 계정의 명시적 삭제 기록은 유지해 자동 복원을 막는다. 취소하거나 실패한 로그인은 등록되지 않은 슬롯을 정리하고 실행 가능한 계정으로 노출하지 않는다.

### OAuth 실행과 입력 경계의 타입 검증 (2026-10-02)

- 계정 실행 해제 콜백은 모델 어댑터와 스트리밍 클라이언트의 명시적 계약으로 전달한다. 내부 값을 unknown으로 넓힌 뒤 속성을 탐색하지 않는다.
- OAuth 계정과 워크플로 실행의 DB 조회 결과, 보고서 HTTP 응답, 테스트 워커 IPC 메시지는 Effect Schema로 검증한다. 실패 가능한 계정 작업은 Effect.tryPromise로 오류 채널에 담는다.
- 테마 선택기의 기존 표시를 유지하기 위해 SelectTrigger에 ghost variant를 추가하고 스타일을 UI 컴포넌트에서 관리한다.

### OpenAI 호환 self-hosted 모델 연결 (2026-10-03)

- 사용자가 지정한 지원 범위는 설치된 `@tanstack/ai-openai/compatible` adapter다. 기존 OpenAI·Anthropic 구독 로그인과 분리된 `openai-compatible` provider로 연결한다.
- 첫 구현은 endpoint 하나와 Chat Completions 프로토콜만 사용한다. Responses API, Ollama 네이티브 adapter, 서버별 전용 옵션과 provider-hosted 도구는 포함하지 않는다.
- Base URL, 수동 모델 ID, 서버의 실제 context window와 출력 한도를 설정한다. 모델 목록 조회는 보조 기능이며 `/models`를 제공하지 않는 서버도 수동 모델 등록으로 사용할 수 있어야 한다. API key는 선택 사항이고 OS keychain에만 저장한다.
- 스트리밍과 취소는 기존 에이전트 실행 경계를 재사용한다. function calling을 지원하는 모델은 기존 호스트 도구·MCP·승인 흐름을 사용하고, tool calling을 끄면 도구를 실제 요청에서 제외한다.
- 연결 실패 시 cloud provider로 자동 전환하지 않는다. 로컬 모델 연결은 앱 전체 오프라인 실행을 의미하지 않으며, 별도 MCP·검색·embedding의 외부 통신 정책은 그대로 적용된다.
- adapter 호환 계약을 구현하고 mock 서버로 검증한다. 개별 서버·모델의 호환성은 실제 연결 테스트 전까지 보장하지 않는다.

### OpenAI 호환 연결의 Effect 경계와 수명 (2026-10-04)

- 설정·키체인·HTTP는 Effect 서비스와 tagged error로 합성한다. 단일 fetch의 취소는 `Effect.tryPromise`가 전달한 신호와 `Effect.timeout`으로 처리하며, 별도의 `AbortSignal.timeout` 타이머는 만들지 않는다. 취소와 타임아웃의 mock 회귀를 구분해 확인한다.
- 키체인과 설정 파일은 원자적 단일 저장소가 아니다. 같은 서비스의 동시 갱신·모델 선택과 설정·키 읽기는 한 permit에서 직렬화하고, 시작한 저장 작업은 완료 여부를 확인하기 전 중단하지 않는다. 키 쓰기가 결과 미확정으로 실패하거나 키 기록 뒤 설정 기록에 실패하면 부분 저장으로 보고하며 자동 재실행·임의 rollback은 하지 않는다. 키체인 항목의 새 형식은 서버 URL과 키를 함께 담아 해당 URL에서만 인증에 사용한다(기존 일반 키는 이전 서버에 한해 유지). 키가 있을 때 주소 변경에는 키 교체 또는 명시적 삭제가 필요하다.
- compatible SDK의 동기 adapter 생성·Promise keyring·async iterable 스트림은 상호운용 경계로 남긴다. adapter마다 설정과 키를 고정하고, SDK 요청 취소 신호와 run 종료 `releaseRun`을 결합하여 진행 중 네트워크 요청을 중단한다. 중앙 owner·승인·run 보호 로직은 변경하지 않는다.
- 설정 API의 JSON Promise는 React Router 바깥 경계에서 Effect로 변환하고 안전한 HTTP 오류만 응답한다. React UI에는 Effect를 들이지 않으며 모델 추천은 기존 shadcn 버튼으로 제공하되 직접 입력을 유지한다. 컨텍스트 용량 검사는 휴리스틱이며 실제 tokenizer 계산 또는 모든 로컬 서버 호환성을 보장하지 않는다.

### 모델 연결·vendor·전용 도구 지원의 분리 (2026-10-04)

- `ProviderId`의 기존 문자열은 설정·DB·API의 모델 연결 식별자로 유지한다. `openai-compatible`은 회사 이름이 아니라 endpoint 연결 방식이다. 회사와 native tool schema namespace는 `ProviderVendor`로 표현한다.
- 문자열 집합의 부분집합만으로 인증·도구 지원을 추론하지 않는다. `ProviderConnection`의 `subscription / compatible-endpoint` 태그로 연결 종류를 구분하고, 구독 연결만 `accountProvider`를 갖는다. `NativeToolSupport`의 `vendor-native / unsupported`는 별도로 표현한다.
- runtime은 연결 종류로, native route 생성은 전용 도구 지원 태그로 `switch` 분기한다. 호환 프로토콜이 OpenAI라고 해서 OpenAI OAuth 계정이나 native tool 지원을 부여하지 않는다. `SubscriptionProviderId`·`NativeToolProviderId`는 제거하고 account·tool vendor 이름을 사용한다.
- 공통 chat route와 이미지 승인 initiator는 전체 연결 ID 범위를 사용한다. 호환 chat route는 검증되지 않은 endpoint 설정으로 표시한다. 실제 서버 검증 범위는 [OpenAI 호환 endpoint 검토](openai-compatible.md)에 기록한다.

### 호환 모델 추론 출력과 강도 선택 (2026-10-04)

- 호환 Chat Completions 어댑터가 제공하는 `reasoning_content`·`reasoning` 스트림은 SDK의 `thinking` 항목으로 표시한다. 추론은 기본으로 접고, 진행 중인 추론과 완료된 추론을 구분한다. 최종 답변이나 도구 결과로 취급하지 않는다.
- 강도를 endpoint 전체의 수동 체크박스로 지정하지 않는다. 모델 목록 조회 시 같은 서버의 LM Studio `/api/v1/models` 공개 정보에서 선택 모델의 `capabilities.reasoning.allowed_options`·`default`를 확인한다. 고정된 세 레벨 대신 모델별 공개 옵션을 Chat Completions 계약에 맞춰 제공한다. 실제 LM Studio에서 `off` 전송은 400이고 `none`으로 변환해야 함을 확인했다. `on`은 정확한 강도를 지정하지 않으므로 제외한다.
- 조회 결과는 endpoint 설정 안에 모델 ID·출처와 함께 저장한다. 선택 모델과 ID가 맞는 정보만 사용하고, endpoint·모델 변경 시 다시 조회한다. 인증 키는 같은 서버로만 전달하며 metadata 조회 실패·미지원은 일반 `/v1/models` 결과를 막지 않는다.
- `default`는 서버 기본값을 뜻하며 `reasoning_effort`를 보내지 않는다. 공개된 다른 옵션을 선택할 때만 그 값을 전송한다. 기존 `none` 선택은 알려진 지원 정보가 없으면 서버 기본값으로 처리한다. metadata를 공개하지 않는 vLLM·일반 호환 서버의 강도는 이름으로 추측하지 않는다.

### 호환 모델 metadata 탐지 순서 (2026-10-04)

- OpenAI 호환 프로토콜과 서버 구현을 구분한다. 표준 `/models`는 서버 식별·추론 강도 열거를 보장하지 않는다. `owned_by`는 모델 소유자이며 `organization_owner`를 LM Studio 식별자로 사용하지 않는다.
- 먼저 `/models` 응답의 명시적인 확장을 읽는다. 지원하는 확장 계약은 `capabilities.reasoning.allowed_options`와 선택적인 `default`이며, Chat Completions의 알려진 wire 값을 그대로 제공한다. 이 계약은 OpenAI 표준 필드라는 의미가 아니다. `supported_parameters`에 추론이 있으면 지원 여부만 반영하고 레벨은 추측하지 않는다.
- 별도의 `compatible-model-discovery` 모듈이 서버 확장 탐지를 담당한다. vLLM의 `owned_by: vllm` 힌트나 OpenRouter의 공식 host, 이미 공개된 모델별 지원 정보가 있으면 LM Studio 경로를 조회하지 않는다. 알 수 없는 `/v1` 서버는 같은 서버의 `/api/v1/models`를 2초 제한으로 읽고 LM Studio 응답 계약을 확인한 경우에만 해당 변환을 적용한다. 힌트와 응답 계약은 인증·서버 신뢰의 근거로 사용하지 않는다.
- 알 수 없는 확장·응답 형식·조회 실패는 모델 목록을 막지 않는다. 조회 중 endpoint·모델이 바뀌면 이전 응답을 새 설정에 적용하지 않는다. 새 서버 구현 지원은 탐지 모듈에 해당 서버의 공개 계약을 추가하는 방식으로 확장한다.

### 호환 서버 전용 fallback 제거 (2026-10-04)

- 앞선 자동 서버 탐지 결정을 대체한다. LM Studio `/api/v1/models` fallback과 URL·`owned_by` 기반 서버 분기를 제거한다. 모델 목록의 공개 확장만 읽고, 정보가 없으면 서버 기본값을 유지한다.
- 추론 출력과 추론 강도 제어는 별개다. 공개된 강도 목록이 없으면 `reasoning_effort`를 보내지 않고 강도 선택기를 숨긴다. 서버의 추론 스트림은 강도 정보 없이도 표시·저장·복원한다. 지원 파라미터 이름만으로 레벨을 생성하지 않는다.
- 이전 `lm-studio` 출처 캐시는 설정 파일을 읽을 수 있도록 schema에서 허용하지만 런타임의 지원 강도·지원 여부에는 반영하지 않는다. 다음 모델 목록 조회 성공 시 현재 공개 정보로 교체하거나 제거한다. endpoint 설정이나 사용자 채팅 데이터의 별도 마이그레이션은 하지 않는다.
  - (2026-11-03) `lm-studio`를 쓰던 코드는 같은 날 들어와 지워져 어느 GitHub 릴리스에도 없었다. 그래서 schema는 `models` 출처만 받는다.

### 식별된 호환 서버의 공식 강도표 (2026-10-25)

- 2026-10-04 서버 분기 금지를 한 가지 경우에만 완화한다. 이미 읽는 `/models` 응답만으로 서버를 식별할 수 있고(추가 요청·URL·이름 추측 없이), 그 서버의 공식 소스가 실행하는 모든 모델에 대해 받는 강도를 고정할 때 그 표를 쓴다. 모델 목록이 `capabilities.reasoning`을 공개하면 공개 정보가 우선한다.
- Strata(Niko1221/Strata)는 `owned_by: "strata"`로 식별한다. `serve/frontend.py`의 `EFFORT`가 모든 모델 계열에서 `none`·`low`·`medium`·`high`를 받으므로 이 넷을 제공한다(`high`는 템플릿 기본값 `xhigh`). DeepSeek 계열만 받는 `max`·숫자 강도는 `/models`로 계열을 구분할 수 없어 제공하지 않는다.
- `default`는 계속 `reasoning_effort`를 보내지 않는다. Strata에서는 웹 앱 공유 Chat 설정, 그다음 `strata-<model>.json`의 `reasoning_effort`, 없으면 모델 기본값이 적용된다.
- vLLM은 `owned_by: "vllm"`으로 식별되지만 강도는 모델 chat template이 정하므로 표를 두지 않는다. 실제 GLM-5.3 템플릿은 `reasoning_effort`를 프롬프트에 반영하지 않았다.

### 도구 JSON Schema와 호환 서버의 non-strict 도구 (2026-10-25)

- `toToolSchema`는 Effect 스키마를 `onExcessProperty: "error"`로 변환해 닫힌 object를 내보낸다. 도구 인자 decode는 그대로 정의되지 않은 키를 버린다. Effect가 `Schema.Int`의 안전 정수 범위 위에 더한 범위·설명을 `allOf`로 내보내면, 같은 값을 통과시키는 더 좁은 범위와 멤버의 설명으로 부모에 접는다. 실제로 자유 형식인 객체(`run_skill`·`save_code_skill`의 `input`)와 외부 MCP 스키마는 그대로 둔다.
- 호환 서버에는 도구를 strict로 보내지 않는다. strict는 선택 필드를 required + nullable로 바꾸는데, vLLM GLM-5.3과 strata Qwen3.8-Flash-Next 실측에서 모델이 null 대신 추측값을 채웠다(`glob: "*"`로 하위 폴더 제외). SDK가 strict로 바꾼 도구만 SDK가 받은 원래 스키마와 `strict: false`로 되돌리고, SDK가 이미 non-strict로 보낸 도구는 그대로 둔다.

### 채팅 실행의 공급자별 모델 선택 정규화 (2026-10-04)

- `ActiveProvider.selected`는 글로벌 설정의 provider만 읽고 해당 공급자의 `models.selected`를 사용한다. UI 모델 목록과 실제 채팅이 같은 정규화된 모델·강도 선택을 사용하며, 다른 provider로 우회하지 않는다.
- 호환 모델의 지원 정보가 없는데 이전 `low` 등이 설정에 남아 있으면 공급자 계약에 따라 `default`로 실행한다. 명시적으로 지원되지 않는 강도를 새로 선택하는 요청과 잘못된 모델·provider는 계속 거절한다.

### 호환 모델 템플릿 오류의 요청 구성 진단 (2026-10-04)

- `No user query found in messages` 오류에는 실제 HTTP 요청의 메시지 총수·user/assistant/tool 수와 첫·마지막 역할을 덧붙인다. SDK의 `RUN_ERROR` 이벤트와 예외 양쪽에서 원래 오류를 보존하며, 본문·모델 지침·도구 인수·인증 정보를 진단에 추가하지 않는다.
- 저장 이력에 사용자 메시지가 있다는 사실만으로 실패 요청에도 질문이 있었다고 단정하지 않는다. 모델 템플릿을 자동 교체하거나 가짜 사용자 질문을 삽입하지 않는다. 실패 요청의 구성을 확인한 뒤 해당 경계를 수정한다.
- 역할 개수만으로 서버의 질문 판별 결과를 추정하지 않는다. 추가 진단에는 실행에 고정된 모델 ID, 전송한 도구 정의 개수, 사용자 content의 문자열 길이 또는 parts 개수와 `<tool_response>` 전체 감싸기 여부를 포함한다. 본문은 여전히 기록하지 않는다. 이 감싸기 정보는 Qwen 계열 템플릿을 조사하기 위한 관찰값이며 호환 프로토콜 전체의 사용자 질문 규칙으로 적용하지 않는다.

### 모델 전환 시 근거 기반 인계 (2026-10-05)

- 공급자·모델 또는 호환 서버 endpoint가 바뀌면 이전 모델의 전체 대화·reasoning·도구 프로토콜을 재전송하지 않는다. 검증된 기존 요약 최대 3,000자와 최근 근거 최대 20개·4,000자, 실제 마지막 사용자 요청과 전환 후 이력을 모델에 보낸다. 근거 발췌는 항목당 최대 180자이며 완전한 원문이나 실행 증명이 아님을 명시한다.
- 기존 skills와 `find_memory`·`read_evidence`로 현재 작업에 필요한 내용만 조회하도록 안내한다. 현재 Goal/Plan·권한·도구 목록은 기존 런타임이 제공하며, 인계 요약을 승인이나 새 사용자 지시로 사용하지 않는다. 실제 사용자 질문이 없는 이력에는 질문을 만들어 넣지 않는다.
- TanStack AI의 canonical `messages`와 persistence를 유지하고 `onConfig`의 `providerMessages`로 전송 이력만 조정한다. worker 실행도 owner middleware가 만든 `providerMessages`를 사용한다. 전환 경계와 인계 문맥은 기존 SDK MetadataStore에 저장해 실패·재시작 후에도 같은 전환을 유지한다. endpoint 식별에는 URL의 해시를 사용하며 인증 키는 저장하지 않는다.
- 전환 전 결과가 없는 호출은 SDK `resumeToolState.cancelledToolCallIds`로 자동 재실행을 막는다. 현재 실행에 명시적인 승인 응답이 있는 호출은 SDK 승인 흐름을 따른다. 새 실행에서 완료한 호출·결과는 정상적으로 전달하며, 취소는 과거 호출의 실행 여부를 증명하지 않으므로 작업 반복 전 근거를 확인한다.
- 원본 채팅·기억 evidence는 삭제하지 않는다. 사용자 DB에 별도 마이그레이션을 적용하지 않으며 다음 실행에서 전환 상태를 기록한다. 기존 이력에 endpoint 식별 상태가 없는 경우 같은 모델 이름의 과거 endpoint 변경은 추측하지 않는다.
- 수정(2026-10-14): 첫 항목의 3,000자 요약과 근거 20개 발췌를 없앴다. 전환 경계 이전 대화는 버리지 않고 공급자 중립 형태로 보낸다. 사용자 턴은 그대로, assistant 턴은 글만 남기고 reasoning은 뺀다. 이전 도구 호출은 기록된 결과 노드를 가리키는 한 줄 포인터가 되고, 결과가 없는 호출은 실행 여부를 모른다고 적는다. 전환 후 결과가 들어온 호출만 실제 호출로 짝을 맞춘다. 사용자 턴 위치가 그대로라 일반 compact(검증된 요약 블록, 답한 도구 출력 포인터, `leaveOutAt` 초과 시 오래된 것부터 빼기)가 다른 대화와 똑같이 적용된다. 별도 축약 경로가 있으면 전환 직전 몇 턴이 180자 발췌로만 남아 맥락 손실이 컸고, 크기와 무관하게 같은 규칙으로 줄이는 compact 원칙과도 어긋났다. 이전에 저장된 `context`는 읽기만 허용하고 보내지 않는다.

### 모델 인계 경계의 메시지 식별 (2026-10-05)

- 모델 전환 경계는 메시지 ID로 찾고, JSON 객체 필드 순서에 영향받지 않는 해시로 내용을 검증한다. UI 복원 과정의 도구 메시지 분리나 빈 사용자 메시지 제거로 배열 위치가 바뀌어도 동일한 경계를 유지한다. ID가 없는 메시지는 기존 위치 검사를 사용한다.
- 기존 경계는 저장 이력에서 이전 해시가 일치하는 메시지를 확인한 경우에만 새 형식으로 기록한다. 경계가 없거나 내용이 달라졌으면 계속 실패하며, 과거 도구 실행을 임의로 재생하거나 대화를 삭제하지 않는다.

### OpenAI 호환 응답 진단 (2026-10-06)

> 대체됨: "OpenAI 호환 응답 원본 기록 제거"(2026-10-12)에서 이 기록을 없앴다.

- OpenAI 호환 채팅의 HTTP 응답 본문을 SDK가 읽는 순서대로 `diagnostics/openai-compatible`에 기록한다. `.raw`는 파싱 전 응답 바이트, `.jsonl`은 세션·실행 ID, adapter별 요청 순번, 헤더 수신 시간, 청크별 바이트 수와 완료·취소·실패 단계다. 헤더 이전 실패와 본문 스트림 실패를 구분한다.
- 사용자 요청에 따라 원본 응답을 로컬에 저장하며 요청 본문과 인증 헤더는 저장하지 않는다. 응답 헤더는 content type·길이와 요청 추적 ID 등 허용 목록만 기록한다. 파일 권한은 0600, 폴더 권한은 0700이다. 원본은 요청당 32 MiB까지 저장하고 초과 여부와 전체 수신 크기를 기록한다.
- 응답을 복제하거나 백그라운드에서 읽지 않는다. 소비자 취소를 원본 스트림으로 전달하고, 진단 파일 쓰기 실패는 로그로 알리되 원래 HTTP 결과와 오류를 유지한다. 이전 실패의 원본 응답은 소급 복원하지 못한다.

### 대화 Link 전환과 검증 범위 (2026-10-06)

- 일반 대화 목록 이동은 React Router `Link`를 사용한다. URL 인코딩과 브라우저 뒤로/앞으로·modifier 새 탭 동작을 유지하며 root QueryClient·shell·전역 SSE를 문서 이동으로 다시 만들지 않는다. `preventScrollReset`으로 공통 shell의 스크롤 초기화를 막는다.
- 같은 페이지에서 같은 세션의 lease claim/release는 요청 완료 순서대로 직렬화한다. 빠른 A→B→A 재진입에서 이전 cleanup release가 새 claim 뒤에 적용되지 않게 하며, 다른 세션 요청은 병렬로 진행한다. 실패한 요청의 결과는 호출자에게 전달하고 다음 요청의 진행을 막지 않는다. pagehide beacon 정책은 유지한다.
- 브라우저 전환 회귀 검증은 로그인·모델·history·lease를 브라우저에서만 대체하고 서버 변경과 메시지 전송을 차단한다. fixture UI 격리 검증과 실제 서버·모델 실행 검증을 구분하며 document reload 제거만으로 history 저장소 처리·hydration·API 지연 개선을 완료했다고 보고하지 않는다.

### Catalog 공유와 공개 reasoning 스트림 안전 계약 (2026-10-07)

- 동일 identity의 catalog 조회는 공유하며 성공 캐시와 실패 재시도·owner/waiter 취소를 구분한다. 합성 upstream 비교를 실제 HTTP endpoint나 UI blocking 개선으로 보고하지 않는다.
- 공개 summary의 text/part/ID 상태에 명시적인 상한을 적용하고 초과·중복·충돌·불완전 종료는 typed failure로 처리한다. 원본 transcript를 성공한 것처럼 자르거나 암호화 추론을 공개 내용으로 복호화하지 않는다.
- 미완료 native tool/reasoning block에서 정상 RUN_FINISHED를 만들지 않으며 취소는 실패 본문이나 정상 완료로 바꾸지 않는다. 공급자 오류 본문 대신 안전한 코드·reason을 유지한다.
- 실제 SDK chat→withPersistence→reconstructChat 통합 fixture로 공개 thinking/text 복원과 opaque reasoning 비노출을 검증한다. fixture는 메모리 저장소이며 운영 SQLite·실제 provider 증상 재현과 구분한다.
- 병행 소스 리팩토링을 보존하고 현재 회귀 결과와 역사적 결과를 나눈다. 측정 범위와 잔여 조건은 `docs/performance-api-streaming.md`에 기록한다.

### 호환 공급자 설정 응답의 공유 스키마 (2026-10-07)

- 브라우저의 호환 공급자 설정 요청은 서버와 동일한 설정·상태 스키마를 사용한다. 순수 스키마만 노출하는 `memory-agent/compatible-config` 경로로 연결하며 응답과 변경 요청을 경계에서 검증한다.
- 부분 저장 가능성이 있는 409 응답은 `PartialWrite`로 구분하고 기존 새로고침 안내를 유지한다. 실패 응답의 비공개 본문은 읽거나 표시하지 않으며 요청과 응답 소비는 같은 Effect Scope에서 취소한다.

### OpenAI 공개 reasoning summary 스트림 (2026-10-07)

- OpenAI의 공개 reasoning summary 시작·증분·종료 이벤트는 summary part별 SDK reasoning 메시지로 전달한다. 종료 이벤트의 전체 텍스트는 이미 전달한 증분을 중복 출력하지 않는다.
- 공개 summary와 암호화 reasoning의 식별자를 분리하고, 암호화 reasoning을 다음 공급자 요청에 전달하는 기존 계약은 유지한다. summary 이벤트를 Anthropic content block 종료로 해석하지 않는다.

### 보조 모델 호출의 취소와 시간 제한 (2026-10-07)

- 권한 분류와 턴 요약의 모델 호출은 Effect가 시간 제한과 취소를 소유한다. AbortController를 요구하는 SDK에는 호출 Fiber의 신호를 연결하고, SDK rejection과 동기 예외를 typed error로 변환한다.
- 권한 분류의 60초 제한은 provider 준비를 포함한다. timeout과 요청 실패, 예상하지 못한 결함은 사용자 확인으로 돌아가며, Fiber interruption은 전파한다. 턴 요약의 백그라운드 작업은 서비스 Scope 종료 시 취소한다.
- 보조 호출의 UUID는 Crypto 서비스를 사용하고 기본 Node Layer는 NodeCrypto로 제공한다. RouteCatalog의 기본 시각은 런타임 Clock을 사용하고 snapshot 갱신은 Ref의 원자적 변경으로 기록한다.

### codex 런타임 제거 (2026-10-12 기록)

- codex app-server(JSON-RPC over stdio)와 번들 codex 런타임은 2026-09-19 커밋 `ca4a525`에서 제거했고, 구독 OAuth로 공급자 API를 직접 부르는 subscription provider runtime(`f3a2120`)이 대신한다. 이 결정을 늦게 기록한다.
- 앱은 codex를 받거나 실행하지 않는다. codex 다운로드·재시도, `CODEX_HOME`, `turn/steer`, `codexAgentLoop`, codex 샌드박스와 skill 설정에 관한 앞의 결정은 역사 기록이며 현재 동작의 근거로 쓰지 않는다.
- 코드에 남은 `codex` 이름은 Codex CLI 대화 가져오기(`imports/codex.ts`), 자격 증명 거부 경로 `.codex`, ChatGPT 구독 API의 공식 경로·originator 값, 외부 ACP 에이전트(codex-acp) 같은 런타임과 무관한 용도다.
- 대기 메시지의 전달 방식 `steer`를 없앤다(2026-11-24). codex가 실행 중인 턴에 메시지를 바로 넣은 기록이며, 지금은 어떤 run도 그렇게 전달하지 않는다. 옛 행은 `tool_boundary`로 바꾼다. 두 경우 모두 run 도중 모델에 닿았고 화면도 대화 안에 같이 보여 주므로 표시가 달라지지 않는다. `queued_messages`는 CHECK를 바꾸려고 rowid째 다시 만든다.

### OAuth refresh 거절의 로그아웃 범위 (2026-10-12)

- 앞의 "OAuth 로그인 만료"(2026-09-21)에서 refresh가 400·401·403이거나 응답을 읽지 못하면 로그인을 지우던 규칙을 좁힌다. 저장된 로그인은 refresh가 401이거나, 400이면서 OAuth 오류 코드가 `invalid_grant`일 때만 지운다.
  - 403은 edge proxy·지역 차단·속도 제한도 돌려주는 상태이고, 다른 400은 우리 요청의 결함일 수 있으며, 읽지 못한 성공 응답은 저장된 토큰에 대해 아무것도 알려 주지 않는다. 이 경우 로그인을 보존하고 상태 조회는 실패로 알린다.
- refresh는 잠금 안에서 저장소를 다시 읽는다. 기다리는 동안 다른 refresh가 토큰을 바꿨으면 새 자격 증명을 그대로 쓰고, 그사이 로그아웃됐으면 `not_connected`로 끝낸다. refresh token은 회전하므로, 이전 토큰으로 다시 refresh하면 거절되어 방금 받은 새 로그인을 지우거나 로그아웃한 계정을 되살릴 수 있었다.

### OpenAI 호환 응답 원본 기록 제거 (2026-10-12)

- 2026-10-06에 넣은 `diagnostics/openai-compatible` 응답 원본(`.raw`)·청크 기록(`.jsonl`)을 없앤다. 항상 켜져 있어 호환 모델을 쓸수록 디스크가 늘고 비밀 가리기를 거치지 않은 모델 출력이 대화 DB 밖에 남았지만, 조사 이후 쓰이지 않았다.
- 템플릿 오류(`No user query found in messages`)에 요청 구성을 덧붙이는 진단(2026-10-04)은 본문을 저장하지 않으므로 유지한다. 이미 만들어진 진단 파일은 앱이 지우지 않는다.

### 계정별 구독 쿼터 상태 (2026-10-12)

- 계정별 구독 쿼터는 `GET /api/accounts/quota?provider=`가 `observed`·`stale`·`unavailable` 상태의 서로소 유니온으로 돌려준다. 공급자별 경로는 `subscriptionQuotaRoutes` 정적 표가 정한다. 허용·검증된 경로가 없으므로 OpenAI는 `no_permitted_route`, Anthropic은 `provider_policy_restricted`로 조회 불가를 명시하고 내부 사용량 엔드포인트(`/wham/usage`, `/api/oauth/usage`)는 호출하지 않는다. 로컬 토큰·응답 수로 대신하지 않는다. V1 실계정 검증과 비공식 경로 채택은 사용자 결정 전까지 하지 않는다.
- V1(2026-10-12, 사용자 승인): 앱 코드(`anthropicSubscriptionUsageProbe`, `eval/anthropic-usage-probe.ts`)로 앱 DB를 읽기 전용으로 열어 유일한 Anthropic 프로필을 고르고 `/api/oauth/usage`에 1회 요청했다. `Database.layer`는 열 때 항상 migration 트랜잭션을 시작해 읽기 전용으로 열 수 없으므로, 기존 eval과 같은 `readOnly` `DatabaseSync` + `listOAuthProfiles` 경로를 쓴다. 응답은 200이었지만 증거일 뿐이며 `SubscriptionQuota`는 사용자가 채택을 결정하기 전까지 `unavailable`을 유지한다. 결과는 [subscription-quota-research.md](subscription-quota-research.md)에 있다.
- M5 채택(2026-10-12, 사용자 결정): Anthropic 계정 쿼터는 `/api/oauth/usage`의 `five_hour`·`seven_day` `utilization`과 `resets_at`을 `observed`로 보여 준다. 소비자 로그인 자격 증명의 제3자 사용을 제한하는 약관 위험은 사용자가 감수했다. `subscriptionQuotaRoutes` 표와 `provider_policy_restricted`는 없앴고, OpenAI는 계속 `no_permitted_route`다.
- OpenAI 채택(2026-10-12, 사용자 결정): OpenAI 계정 쿼터는 Codex가 쓰는 ChatGPT 백엔드 `/wham/usage`의 `rate_limit.primary_window`·`secondary_window`(`used_percent`, `limit_window_seconds`, `reset_at`)를 `observed`로 보여 준다. Codex 경로는 OpenAI에만 쓰고 Anthropic은 `/api/oauth/usage`를 그대로 둔다. 만료된 토큰은 갱신하지 않고 재시도하지 않는다. `no_permitted_route`는 없앴다.
  - 조회는 저장된 access token만 쓰고 refresh하지 않는다. refresh token이 회전하므로 모델 요청의 refresh와 겹치면 로그인이 깨질 수 있다. 만료됐으면 요청 없이 실패한다.
  - 계정별 조회는 `Cache`로 1분에 한 번까지만 보내고 동시 조회는 2개로 제한한다. 실패하면 마지막 관측값을 `stale`로 돌려주고, 관측값이 없으면 `credential_expired`·`lookup_failed`로 조회 불가를 명시한다.
- 조회 간격 조정(2026-10-31, 사용자 결정): 계정별 조회 캐시를 1분에서 5분으로 늘린다. 공급자가 429를 돌려주면 그 계정은 `Retry-After`(초 또는 HTTP 날짜)가 지날 때까지, 최소 5분 동안 다시 요청하지 않고 마지막 관측값을 `stale`로 보여 준다. 제한 중에 다시 물으면 제한만 길어질 수 있기 때문이다. 429는 조회 불가 이유로 따로 나누지 않고 `lookup_failed`로 보인다.

### 호환 모델의 이미지 입력 (2026-11-02, 사용자 결정)

- OpenAI 호환 모델의 이미지 입력 허용은 모델 등록 설정으로 정한다. 서버의 모델 목록에 `data[].architecture.input_modalities`에 `"image"`가 있으면 체크박스 기본값을 켬으로 채우고, 사용자는 모델 등록 화면에서 언제든 바꾼다. 사용자가 바꾼 값은 이후 모델 목록 조회가 덮지 않는다.
  - 근거: llama.cpp의 `server_model_architecture_json`과 OpenRouter가 같은 필드로 입력 모달리티를 공개한다(2026-11-02 소스·문서 조사). Ollama와 vLLM의 `/models`는 입력 종류를 알려 주지 않으므로 이들 서버의 기본값은 끔이고, 사용자가 직접 켠다.
  - 서버 전용 fallback은 두지 않는다(2026-10-04 결정 유지).
- 꺼진 모델의 새 이미지 첨부는 지금처럼 `images_not_supported`로 거절한다. 이미지가 든 대화를 꺼진 모델로 계속 이어 보낼 때는 이전 이미지를 `[image from an earlier message]` 글로 바꿔 보낸다.
- 문맥 크기 검사는 base64 글자 수로 이미지를 세지 않는다. 이미지 한 장은 고정 1,000토큰으로 센다(Open WebUI·Continue·Codex가 쓰는 값의 범위, 2026-11-02 조사).
- 이전 턴의 이미지는 매 요청 다시 보내는 것이 기본이다(LibreChat·Open WebUI·Jan·llama.cpp 웹 UI·LobeChat·AnythingLLM·Codex CLI·Cline·Roo Code·OpenCode·Continue 조사, 2026-11-02). llama.cpp 서버가 요청 앞부분을 재사용하고 이미지를 원본 바이트 해시로 구별해 같은 이미지의 재계산을 피하므로, 이미지를 빼는 정리는 컨텍스트가 넘칠 때만 하고 오래된 이미지부터 넉넉한 한 번의 감축으로 바꾼다(OpenCode 방식). 감축은 compatible 가드가 한다: 가장 최근 이미지가 든 메시지의 이미지는 남기고 그보다 오래된 이미지를 모두 `[image from an earlier message]` 글로 바꾸되, 이번에 보내는 요청에서만 그렇게 하고 저장된 메시지는 그대로 둔다. 그래도 넘치면 `ContextLimitExceeded`로 거절한다.
- 로컬 서버가 WebP를 못 읽을 수 있어(llama.cpp의 `mtmd`는 `stb_image`로 읽고 WebP는 ffmpeg(`MTMD_VIDEO`) 빌드에서만), 모델에 보내는 이미지 사본은 WebP 대신 JPEG로 만든다.

### 공급자 전환과 상태 조회의 대기 경계 (2026-10-15)

- 계정·모델 선택 API의 성공은 기다리되, usage·auth·다른 공급자 모델 목록 갱신은 React Query가 별도로 관리한다. 조회 실패는 해당 query에 남으며 계정 저장 실패와 혼동하지 않는다.
- 계정을 바꾸면 이전 계정의 진행 중 모델 조회를 취소하고 새 계정의 목록으로 기본 모델을 선택한다. 모델 저장 성공 응답을 모든 공급자 query의 선택 상태에 반영한 뒤 목록을 갱신하여 늦은 이전 응답이 선택을 되돌리지 않게 한다.
- 전환 중에는 계정 메뉴에서 중복 전환을 막는다. usage 조회의 인증·캐시·실패 계약은 유지한다.

## 대화·실행·기록

### 대화 상태 (2026-09-14)

- 새로고침이나 탭 닫기 뒤 복원은 서버가 권위를 갖는다. TanStack AI의 `@tanstack/ai-persistence`(`withPersistence` + `reconstructChat`)를 쓰고, 저장소는 앱 SQLite에 직접 구현한다.
  - 이유: 승인 대기처럼 클라이언트 메모리에만 있던 상태가 새로고침으로 사라졌다. 브라우저 저장소는 다른 탭, 기기와 어긋나고, TanStack이 run, interrupt 계약과 conformance 테스트를 이미 제공한다.
- TanStack threadId는 세션 id로 고정한다. 한 세션에 대화 하나.
- chat state는 화면 복원용이다. 기억, 근거의 원본은 `nodes`이고, chat state가 없는 세션은 노드에서 대화를 만든다.
- UI가 따로 쓰던 `GET /api/sessions/:session/messages`는 `GET /api/chat` 복원으로 대체해 없앴다.

### 실행 재연결, 취소, 재시작 (2026-09-14)

- run은 HTTP 요청에 묶지 않는다. 새로고침이나 탭 닫기는 run을 멈추지 않고(R10: 재연결은 재실행이 아님), 멈추는 길은 명시적 취소(`POST /api/sessions/:session/cancel`)뿐이다.
  - 모든 chunk를 TanStack delivery durability 로그(`memoryStream`, batch 1)에 먼저 쓰고 보낸다. 새로고침한 페이지는 hydrate가 알려준 진행 중 run에 `joinRun`으로 붙어 처음부터 다시 읽는다.
  - 로그는 프로세스 메모리에 둔다. 앱은 로컬 단일 프로세스이고, 프로세스가 죽으면 codex 턴도 함께 끝나 이어 읽을 대상이 없다.
- 답변이 멈춘 것처럼 보이지 않게, 대화 영역이 run 상태를 직접 보여 준다(2026-09-15). 답변 중 도구와 도구 사이에는 "작업 중…"을 둔다. 페이지가 생성 중이 아닐 때는 run 기록으로 구분해 알린다: 서버에서 아직 답하는 중인데 이 페이지만 끊김(2초마다 확인, "다시 연결"), 승인 요청 없이 중단됨, 도구만 쓰고 답변 글 없이 완료됨, 재시작으로 끊김(기록 상태와 상관없이 오류 코드로), 멈춤, 실패. 입력창 아래 작은 "답변 중" 표시만으로는 다른 기기 사용자가 멈춘 것과 구분하지 못했다.
- 취소는 run 기록에 요청을 남기고(`requestRunCancel`) 같은 프로세스의 run을 `RUN_CANCEL_REASON`으로 abort한다. codex 턴도 `turn/interrupt`한다. 응답은 최대 5초 기다려 실제로 멈췄는지(`stopped`)와 기록 상태를 따로 알려준다(취소 요청과 실제 종료 구분).
  - 승인 대기 중인 run의 취소는 두지 않는다. 그때는 거부로 답한다.
- 한 세션에는 동시에 run 하나만 둔다. 진행 중에 새 요청은 409 `run_in_progress`.
- 서버가 시작할 때 `running`으로 남은 run은 `failed`(`server_restarted`)로 기록한다. 자동으로 다시 실행하지 않고 화면에 알린다. 다시 보낼지는 사용자가 정한다.
- 승인 대기는 재시작 뒤에도 답할 수 있다. 대기 중인 codex 턴은 사라졌으므로 승인 후에는 대화 기록을 넣은 새 codex 스레드로 이어간다.
- 쓰던 답변도 대화에 남긴다: 1초마다 스냅샷, 취소, 실패 시 즉시 저장. 새로고침, 재시작 뒤 화면이 사용자가 이미 본 내용과 같게.

### 세션 소유권 (2026-09-14)

- PRD R03의 "창"은 웹에서 브라우저 탭이다. 탭마다 holder id를 sessionStorage에 두어, 새로고침한 탭은 같은 탭으로 소유권을 유지하고 다른 탭, 창은 다른 holder가 된다.
- 세션을 연 탭은 아무도 쓰지 않으면 소유권(lease)을 얻고, 다른 탭이 쓰고 있으면 읽기 전용으로 연다. 읽기 전용 탭은 3초마다 상태를 확인해 소유 탭의 새 run을 따라 보여준다.
- 소유 탭이 떠나도 읽기 전용 탭은 자동으로 넘겨받지 않는다. "이어서 작업"을 누르면 서버가 다시 확인하고, 아직 다른 탭이 쓰고 있으면 거절해 읽기 전용을 유지한다.
- 서버가 보내기, 승인 답, 취소 요청의 `X-Session-Holder`를 확인해 소유 탭이 아니면 423으로 거절한다. holder 없는 호출(테스트, 스크립트)은 아무도 소유하지 않은 세션에서만 허용한다.
- lease는 서버 메모리에 둔다(90초, 소유 탭이 20초마다 갱신, 탭을 닫으면 beacon으로 바로 해제). 서버 재시작 뒤에는 열려 있던 소유 탭이 다음 갱신에서 다시 얻는다.
- 알려진 한계: 브라우저의 "탭 복제"는 sessionStorage를 복사해 두 탭이 같은 holder가 된다.

#### 자동 인계와 탭 복제 (2026-10-14)

> 위 절의 "읽기 전용 탭은 자동으로 넘겨받지 않는다"와 탭 복제 한계를 대체한다.

- 소유 탭이 떠나거나(beacon 해제) 갱신을 멈춰 lease가 만료되면, 열려 있던 읽기 전용 탭이 바로 넘겨받는다. 여러 탭이 동시에 요청하면 서버가 하나만 승인하고 나머지는 읽기 전용으로 남는다. "이어서 작업"은 아직 다른 탭이 쓰는 중일 때 다시 확인하는 용도로 남긴다.
- 서버는 만료된 lease를 5초마다 정리하고, 정리할 때마다 그 세션에 `run-state` 이벤트를 보낸다. 읽기 전용 탭은 이 이벤트로 빈 세션을 알아챈다. 만료는 해제와 같게 다뤄서, 실행 중이 아니면 스티어링이 아닌 대기 메시지를 `held`로 바꾼다.
- 탭마다 자기 holder 이름으로 Web Locks 잠금을 페이지가 살아 있는 동안 쥔다. 복제된 탭은 원래 탭이 쥔 잠금을 얻지 못하므로 새 holder를 만든다. 새로고침한 탭은 이전 문서의 잠금이 이미 풀려 있어 같은 holder를 유지한다. Web Locks가 없는 환경에서는 전과 같이 동작한다.

#### 모든 탭이 run을 따라 읽는다 (2026-11-02)

> 위 절의 "읽기 전용 탭은 소유 탭의 새 run을 따라 보여준다"를 넓힌다. 세션 소유권(lease)을 없애는 작업의 첫 단계다.

- 세션을 연 탭은 소유 여부와 상관없이 다른 탭이나 서버(스티어링, Goal, 알림, 칸반 후속 실행)가 시작한 run을 따라 읽는다. 페이지는 run 상태의 최신 run(진행 중인 run, 없으면 마지막 run)을 채팅 세션 Atom에 알리고, 이 탭이 읽지 않은 run이면 자기 run을 읽거나 보내는 중이 아닐 때 대화를 다시 연다. 진행 중이면 이어 붙고, 이미 끝났으면 최신 페이지로 맞춘다.
- 읽기 전용 탭이 run마다 대화를 다시 마운트하던 방식은 버린다. 쓰는 탭에서 같은 방식을 쓰면 입력 중인 편집, 첨부 이미지, 스크롤이 사라지기 때문이다.
- run 하나는 한 번만 다시 연다. 이어 붙지 못한 run은 "답변이 아직 진행 중이에요" 안내와 다시 연결 버튼에 맡긴다.

#### 초안은 세션마다 따로 저장하고 탭끼리 따라가지 않는다 (2026-11-02)

> 세션 lease를 지우는 작업의 3단계다. lease가 없으면 여러 탭이 같은 세션에 입력할 수 있다. 예전에는 키 하나(`context-agent-session-drafts`)에 모든 세션의 초안을 Record로 두고 탭마다 통째로 다시 썼다.

- 사용자 결정: 탭 사이에 초안을 동기화하지 않고, 세션별로 마지막에 입력한 값만 localStorage에 남긴다. 저장은 입력이 바뀔 때만 한다.
- 키는 세션마다 따로다(`context-agent-session-draft:<sessionId>`). 탭은 자기가 입력하는 세션의 키만 쓰므로 다른 세션의 초안을 덮지 않는다. 비면 키를 지운다.
- 탭은 세션을 열 때 저장값을 읽고, 다시 보일 때(`visibilitychange`) 한 번 더 읽는다. 그 탭이 그 뒤로 입력한 초안은 바꾸지 않는다. 빈 초안은 입력하지 않은 것으로 본다. 그래서 다른 탭이 이미 보낸 글이 남아 한 번 더 보내지는 일을 막고, 보내고 비운 탭은 다른 탭이 쓴 글을 받는다.
- 초안은 jotai `atomWithStorage` 대신 Effect atom(`sessionDrafts`)에 둔다. 마운트 전에는 읽지 않아 서버 렌더와 첫 렌더가 맞는다.
- 예전 키는 처음 읽을 때 세션별 키로 옮기고 지운다. 세션별 키에 이미 값이 있으면 덮지 않는다.

### 대기열, 스티어링 (2026-09-14)

- 답변 중에 보낸 메시지는 서버 대기열(`queued_messages`)에 순서대로 둔다. 기본은 다음 도구 호출 경계에서 전달한다: 도구 결과가 돌아올 때 middleware가 codex `turn/steer`로 진행 중인 턴에 넣고, 대화 기록에도 사용자 메시지로 넣는다.
- (2026-10-14 "스티어링 전달 보장"으로 대체) 스티어링은 codex `turn/steer`가 있으므로 제공한다(Ctrl/⌘+Shift+Enter). 바로 턴에 넣고, 대화 기록에는 다음 경계나 run 끝에 넣는다. 지금 넣을 턴이 없으면 거절하고 다른 전달 방식으로 바꾸지 않는다. codex는 스티어링을 쓰고 있던 응답이 끝난 뒤 반영하므로, 화면에는 새 문단으로 이어진다.
- (2026-11-02 "대기 메시지도 서버가 보낸다"로 대체) 도구 호출 없이 정상 완료되면 대기 메시지는 소유 탭이 다음 턴으로 보낸다(서버가 몰래 새 run을 시작하지 않는다). 전달 표시는 "전달됨"뿐이며 반영을 보장하지 않는다.
- 전달된 메시지는 곧바로 대기 목록에서 빠지고 대화 안에 보인다(2026-09-17). 저장된 대화가 놓는 자리를 따른다: 바로 전달은 그때 쓰던 답변 앞, 도구 호출 뒤 전달은 그 도구 호출 뒤다. run이 끝나 대화를 다시 읽으면 저장된 메시지로 바뀐다. 스트리밍 중인 TanStack 메시지 목록은 건드리지 않고 화면에서만 끼워 넣는다.
- 편집은 같은 입력창에서 한다. 웹에서는 Ctrl+↑/↓가 macOS Mission Control과 겹쳐 Alt(⌥)+↑/↓로 고른다. 편집 중 Enter는 저장, Esc는 그 메시지 제거이며 실행 취소로 가지 않는다. 편집 중에는 스티어링하지 않는다. 편집 중인 메시지와 그 뒤 메시지는 전달하지 않는다. 저장하지 않은 편집은 draft로 따로 저장한다.
- (2026-11-02 "대기 메시지도 서버가 보낸다"로 대체) 취소, 실패 뒤, 소유 탭이 없는 채 run이 끝났을 때, 소유 탭이 떠났을 때, 서버 재시작 뒤에는 대기 메시지를 `held`(확인 필요)로 바꾼다. 사용자가 "보내기"로 확인하기 전에는 보내지 않는다.
- 도구 경계, 스티어링으로 전달된 메시지는 run이 끝나면 페이지가 서버 대화를 다시 받아 맞춘다. 페이지가 모르는 메시지가 빠진 채 다음 요청을 보내면 서버 기록을 덮어쓰기 때문이다.
- 대기 메시지의 이미지는 넣을 때 그대로 보내고, 편집은 글만 바꾼다.

#### 스티어링 전달 보장 (2026-10-14)

> 위 절의 `turn/steer` 스티어링은 codex 런타임을 제거한 뒤로 모든 런타임이 거절해서 Ctrl/⌘+Shift+Enter가 항상 409였다. 아래로 대체한다.

- 스티어링(Ctrl/⌘+Shift+Enter)은 지금 쓰고 있는 답변에 끼어든다. 받고 있던 모델 응답을 그 자리에서 끊고(이미 받은 글은 남긴다), 실행을 완료로 마친 뒤 서버가 곧바로 그 메시지를 다음 턴으로 보낸다. 페이지를 닫아도 전달된다. 끊긴 응답에 쓴 토큰은 버리며, 정확성을 비용보다 앞에 둔다.
- 응답이 도구 호출을 시작했거나 도구가 실행 중이면 끊지 않는다. 그 도구가 끝나는 경계에서 대기 메시지와 똑같이 모델이 막 받을 요청에 들어간다. 셸 같은 도구를 중간에 죽이면 부작용이 남기 때문이다.
- Goal worker 실행은 끊지 않는다. 일찍 멈추면 Goal 단계가 끝난 것으로 처리되기 때문이다. 이때도 경계나 답변 끝에서 서버가 보낸다.
- 끊긴 추론은 암호화 값이 없어서 다음 요청에 다시 보내지 않는다.
- 순서는 그대로다. 스티어링하면 앞에서 기다리던 대기 메시지도 함께 스티어링 상태가 된다. 서버는 한 턴에 한 메시지씩 보낸다.
- 취소, 실패, 서버 재시작 뒤, 서버가 다음 턴을 시작하지 못했을 때는 다른 대기 메시지처럼 `held`로 바꾼다(R03). 편집하면 스티어링 상태가 풀리고 일반 대기 메시지가 된다. 페이지가 떠난 것만으로는 스티어링 메시지를 `held`로 바꾸지 않는다.
- (2026-11-02 "대기 메시지도 서버가 보낸다"로 대체) 일반 대기 메시지(Enter)는 끊지 않고 다음 도구 호출 경계에서 들어가며, 그 전에 답변이 끝나면 지금처럼 세션을 가진 페이지가 보낸다. 대기열 스냅샷의 `nextDelivery`가 `server`이면 페이지는 보내지 않는다.
- "전달됨"은 이제 모델이 받은 요청에 그 메시지가 들어갔다는 뜻이다. 모델이 그에 맞게 행동했다는 보장은 아니다.
- 런타임 계약의 `steer`, 서브에이전트의 진행 중 턴 스티어링 분기, 스티어링 메시지를 나중에 대화 기록에 넣던 경로는 모두 쓰이지 않아 지웠다. 예전 행의 `delivered_via = 'steer'`는 읽기 위해 남긴다.

#### 대기 메시지도 서버가 보낸다 (2026-11-02)

> 세션 lease를 지우는 작업의 2단계다. 위 두 절에서 "소유 탭이 다음 턴으로 보낸다"와 "소유 탭이 없는 채 run이 끝났을 때, 소유 탭이 떠났을 때 `held`로 바꾼다"를 대체한다. 대기열은 서버에 있어 모든 탭이 같은 목록을 보므로, 보내는 일을 한 탭에 맡길 이유가 없다.

- 답변이 정상으로 끝나면 서버가 대기열 첫 메시지를 곧바로 다음 턴으로 보낸다. 스티어링한 메시지와 일반 대기 메시지(Enter)를 가리지 않는다. 한 턴에 한 메시지씩이고, 그 턴이 끝나면 다음 메시지를 보낸다. 페이지를 닫아도 보낸다.
- 대기열 스냅샷의 `nextDelivery`에서 `ready`(페이지가 보낼 차례)를 지웠다. 첫 메시지가 기다리고 있으면 언제나 `server`다. run 요청의 `forwardedProps.queuedNext`도 지웠다.
- 편집 중인 메시지와 그 뒤 메시지는 지금처럼 보내지 않는다. 편집을 저장하거나, 제거하거나, `held` 메시지를 "보내기"로 확인하면, 도는 run이 없을 때 서버가 다시 보낼 차례를 본다. 저장하지 않은 편집(draft)은 보낼 차례를 바꾸지 않는다.
- `held`는 취소, 실패, 정리 실패, 서버 재시작, 서버가 다음 턴을 시작하지 못했을 때만 남는다. 탭이 떠나거나 lease가 끝난 것만으로는 `held`로 바꾸지 않는다. 취소나 실패 뒤에는 기다리던 메시지가 모두 `held`라, 그 뒤 기다리는 메시지는 사용자가 확인한 것이다.
- 다음 턴을 시작하기 직전에 편집이 끼어들면 그 턴은 `queued_message_not_next`로 거절되고, 기다리던 메시지는 `held`가 된다. 드물고, 사용자가 확인하면 다시 보낸다.

### 대화 보관 (2026-09-15)

- 대화 목록에서 대화를 뺄 수 있다. 첫 단계는 보관이다. 목록(`GET /api/sessions`)에서만 빠지고, 메시지, 기억 노드, 검색, 근거 추적, 정정 edge는 그대로 남는다. 보관함에서 복원하면 목록으로 돌아온다.
  - 완전 삭제(노드, 벡터, FTS, 형태소, edge, 해석, 대화 상태, 안 쓰는 첨부까지)는 다른 대화의 정정 edge와 공유 주제 노드를 어떻게 정리할지 정한 뒤 따로 만든다.
- 답변 중인 대화(409)와 다른 탭이 쓰고 있는 대화(423)는 보관과 복원하지 않는다. 쓰는 사람 모르게 목록에서 사라지지 않게 하기 위해서다.
- 보관한 대화는 목록에서 고를 수 없고, 복원한 뒤 연다. 외부에서 id로 여는 경로(ACP `session/load`)는 막지 않는다.
- 사이드바: 대화 행에 마우스를 올리면 보관 버튼이 보이고, 목록 아래 "보관함 N"을 펼쳐 복원한다. 프로젝트 추가는 설정과 헷갈리지 않게 프로젝트 선택 옆 버튼 → 대화상자로 옮기고, 현재 프로젝트 설정(권한 모드, 다른 프로젝트에서 기억 찾기)은 "<프로젝트> 설정"으로 묶는다.

### 긴 대화 줄이기 (2026-09-17)

> 일부 대체됨: 25% 기준은 "일반 compact 최소 진입 제한 정리"(2026-09-25)에서 없앴다. 도구 결과 포인터와 요약 블록의 현재 규칙은 "요청 구성, compact와 프롬프트 캐시"(2026-09-21)를 따른다. 매 모델 호출 전에 다시 계산하는 규칙은 "모델 요청은 앞 요청에 새 메시지만 붙여 보낸다"(2026-11-08)로 바꿨다.

- 모델에 보내는 대화는 그 모델의 컨텍스트에 대한 비율로 줄인다. 기준은 대화(추정)가 25%를 넘을 때와 55%를 넘을 때 두 가지다.
  - 컨텍스트 크기는 codex가 모델 호출마다 알려 주는 `modelContextWindow`를 모델별로 기억해 쓴다. 이 프로세스에서 아직 호출이 없으면 258,400(272k의 95%, 계정 모델이 모두 같음)으로 본다. `model/list`에는 이 값이 없다.
  - 토큰은 ASCII 4자에 1, 한글과 그 밖의 글자는 1자에 1로 센다. 기본 추정(글자 수 / 4)으로는 한국어 대화가 한참 넘친 뒤에야 줄인다.
- 25%를 넘으면 먼저 이미 답한 도구 출력을 비운다. 도구를 부르지 않은 마지막 assistant 메시지까지의 도구 결과가 대상이고, 진행 중인 run의 도구 결과는 그대로 둔다. 비운 자리에는 그 결과의 노드 id와 read_evidence로 다시 읽으라는 안내만 남긴다.
- 그래도 25%를 넘으면 최근 사용자 턴 4개 앞의 턴을 요약으로 보낸다. 요약이 있는 데까지만 바꾼다.
  - 요약은 run이 끝난 뒤 뒤에서 만든다. 사용자 턴 10개씩 묶어, 선택한 모델을 가장 낮은 추론 강도로 부른다. 대화가 클 때만이 아니라 늘 만들어 두어서, 줄일 때 기다리지 않는다.
  - 한 번 만든 묶음은 바꾸지 않는다. 요약을 매번 새로 쓰면 모델에 보내는 앞부분이 run마다 달라진다.
  - 요약은 저장된 대화가 아니라 세션 노드를 읽고, 각 항목에 근거 노드 id를 붙인다. 모델에는 "근거가 아니라 안내이니 read_evidence로 확인하라"는 머리말과 함께 assistant 메시지로 보낸다.
  - 묶음마다 다음 턴의 사용자 노드를 적어 두고, 대화의 그 턴이 같은 말일 때만 쓴다. 가져온 대화처럼 기록과 맞지 않는 대화에는 요약을 만들지도 쓰지도 않는다.
- 55%를 넘으면 오래된 메시지부터 빼고, 기억에서 find_memory, read_evidence, trace_evidence로 찾으라는 표시를 넣는다.
- 저장하는 대화(화면, 기억)는 줄이지 않는다. 줄이기는 매 모델 호출 전에 저장된 대화에서 다시 계산한다. `@tanstack/ai-compaction`의 체크포인트는 쓰지 않는다. 체크포인트를 이어 쓰면 메시지 위치가 달라져 턴과 요약을 맞출 수 없다. 오래된 메시지 빼기에는 그 패키지의 `evictOldest`를 쓴다.
- `/compact`는 기준과 상관없이 아직 없는 요약을 최근 4턴 앞까지 만들고, 지금까지 답한 도구 출력을 비우고 그 턴들을 요약으로 보낸다. 이후 run에도 그대로 적용한다. 답변 중에는 거절한다(진행 중인 run이 자기 도구 출력을 쓰고 있다). 결과로 비운 도구 출력 수, 요약으로 바꾼 턴 수와 대화의 추정 토큰 변화를 보인다. 요약에 실패해도 도구 출력은 비운다.
  - 이유: 대화 대부분이 도구 출력이고, 원문은 노드로 남아 근거 도구로 다시 읽을 수 있다. 요약도 원문을 가리키기만 하므로 근거 찾기와 함께 쓴다.
- 입력창 아래 상태줄은 이 대화의 마지막 모델 요청이 읽은 토큰(지침과 도구 포함)을 컨텍스트에 대한 비율로 보인다. run 중에는 호출마다 갱신하고(`memory-agent.context` 사용자 정의 이벤트), 60%를 넘으면 경고 색으로 바꾼다. 마우스를 올리면 줄이기 기준과 `/compact`를 알려 준다.

### 요청 구성, compact와 프롬프트 캐시 (2026-09-21)

> 일부 대체됨: 완료된 run의 도구 결과를 포인터로 바꾸는 시점은 "직전 답변 run의 도구 결과 유지"(2026-10-12)에서 한 run 늦췄다. 포인터와 요약 블록은 이제 다시 계산하는 요청부터 보내고, retrieval appendix는 run마다 한 번 찾는다("모델 요청은 앞 요청에 새 메시지만 붙여 보낸다", 2026-11-08).

- 메인 대화는 공통 고정 지침 → 역할 지침 → 스킬·위임 안내와 프로젝트/날짜 문맥 순서로 구성한다. 지침 내용과 권한은 유지하고 지침 자체를 자동 정렬하지 않는다.
- 도구는 이름 순서로 복사 정렬해 등록 순서에 따른 요청 변동을 없앤다. 스키마 내부 순서는 바꾸지 않는다. 지침·메시지·도구 fingerprint에는 원문 대신 SHA-256만 기록한다.
- 완료된 run의 도구 결과는 다음 모델 요청부터 immutable memory node pointer로 바꾼다. 최근 user turns 2개는 원문으로 유지하고, 그 이전은 4턴마다 독립적인 불변 요약 블록으로 단조롭게 누적한다. 새 블록 때문에 이전 요약 메시지를 다시 쓰지 않는다.
- compact가 원문을 생략한 요청에만 현재 질문 기반의 세션 우선 retrieval appendix를 넣는다. 최대 5개·600 estimated tokens이며 최신 user 메시지 바로 앞에 둔다. 결과는 lead일 뿐이므로 답에 쓸 때 `read_evidence`와 `trace_evidence`로 원문과 정정을 확인한다.
  - 2026-11-20: appendix는 `user` 역할로 보낸다. Anthropic은 역할이 같은 메시지를 하나로 합치므로, `assistant`이면 appendix가 직전 답변 끝에 붙는다. 그러면 모델이 자기 답변 끝에 appendix 형식을 흉내 내 없는 node id를 지어냈다. 도구 결과도 Anthropic에서는 `user` 쪽이므로 같은 쪽에 둔다.
- Anthropic 요청은 안정된 system/tool prefix에 ephemeral cache marker를 쓰고, 해당 기능만 거부되면 stream 시작 전에 marker 없이 한 번 재시도한다. ChatGPT Responses는 지원이 확인되지 않은 cache field를 보내지 않고 provider 자동 prefix cache를 사용한다.
- 장기 대화 결정론적 평가에서 현재 기본값은 기존 10턴 결합 요약·최근 4턴 프로파일보다 평균 입력 토큰 39.9% 감소, byte-identical cacheable prefix 2.9%p 증가를 보였다. 대신 summary provider call은 2회에서 6회로 늘었다. 4턴·2턴·600-token 기본값을 유지하고 실제 `cachedTokens`는 운영 context usage로 관측한다. 상세 방법과 재실행 명령은 [긴 대화 compact 평가](./compaction-evaluation.md)에 기록한다.
- 실제 서버 캐시 적중은 provider TTL·라우팅·최소 prefix 길이에 좌우되므로 보장하지 않는다. deterministic 평가는 wire-prefix 안정성을, runtime 지표는 provider가 보고한 `cachedTokens`와 cache ratio를 각각 측정한다.

### 채팅 기록 표시 (2026-09-24)

> 일부 대체됨: `@tanstack/react-virtual` 가상화는 도입 뒤 스트리밍 Markdown(streamdown)과 도구 카드의 높이가 계속 바뀌어 메시지 간격이 어긋나서 제거했다("UI" 절의 2026-09-25 항목). 페이지 크기는 "History pagination의 실제 SDK 저장소 연결"(2026-10-07)에서 20개로 바꿨다.

- 채팅은 서버에 저장된 기록을 처음에 최근 50개만 복원하고, 목록 위쪽으로 스크롤하면 커서로 이전 페이지를 가져온다. 활성 run과 승인 상태는 기록 페이지와 별도로 기존 TanStack AI 복원 계약을 따른다.
- 클라이언트는 `@tanstack/react-virtual`로 화면 근처의 메시지만 렌더링한다. 메시지 높이는 `measureElement`로 측정하고 `anchorTo: "end"`와 안정적인 메시지 ID로 이전 페이지를 앞에 붙여도 보고 있던 위치를 유지한다. `followOnAppend`는 사용자가 아래쪽에 있을 때만 새 응답을 따라 내려간다. 목록 높이와 행 위치는 CSS 변수로 전달한다.
- 첫 진입은 대화 기록이 비동기로 복원되므로 메시지가 들어온 뒤 `scrollToEnd()`를 한 번 호출한다. `initialMeasurementsCache`는 같은 메시지 페이지와 스크롤 오프셋을 함께 복원할 때만 적용할 수 있어 지금은 사용하지 않는다. 이전 페이지의 중복 요청은 TanStack AI 클라이언트가 막고, UI는 실패 여부만 별도 상태로 둔다.
- 채팅 기록의 스크롤·페이지 오류, 승인 batch의 답변 선택, 입력창의 키보드 선택은 각각 해당 컴포넌트가 소유한다. 입력 텍스트는 전송·편집을 결정하는 부모가 controlled 값으로 내려준다. 세션별 미전송 초안만 재시작 뒤에도 남겨야 하므로 기존 `atomWithStorage`에 보관한다(2026-11-02: 세션별 키의 Effect atom으로 옮겼다. "초안은 세션마다 따로 저장하고 탭끼리 따라가지 않는다" 참고). 서버의 이미지 설정은 TanStack Query 캐시에서 읽고, 한 요청의 이미지 생성 진행·결과는 로컬 tagged union으로 표현한다.
- 현재 저장소는 스레드 전체를 JSON 한 행에 저장한다. 페이지 응답 크기와 브라우저 렌더링은 제한하지만 서버가 그 행을 읽는 비용은 남는다. 저장 형식 분할은 실제 조회 측정 뒤에 결정한다.

### 일반 compact 최소 진입 제한 정리 (2026-09-25)

> 일부 대체됨: cache-cold one-shot은 "모델 요청은 앞 요청에 새 메시지만 붙여 보낸다"(2026-11-08)에서 지웠다. 캐시가 식은 요청은 provider의 캐시 시간으로 미리 알고 다시 계산한다.

- 위 2026-09-17의 25% 기준 설명은 현행 구현에 더는 적용되지 않는다. 답변이 끝난 도구 출력은 크기에 관계없이 포인터로 전환하고, 검증된 요약 블록은 준비되는 즉시 이전 원문 턴을 대신한다. 최근 2턴은 원문으로 남기며, 55%를 넘는 오래된 메시지 leave-out과 명시적 cache-cold one-shot은 별개로 유지한다.
- 기존 코드의 25% 분기는 이미 검증된 모든 블록의 마지막을 watermark로 먼저 지정한 다음 같은 블록을 거르는 구조였으므로, 준비된 요약의 선택에 영향을 주지 않았다. 분기 제거 자체를 실제 API 토큰 절감으로 주장하지 않는다. 호환 필드 `compactAtTokens`는 0을 보고하며 UI는 더 이상 잘못된 임계값을 안내하지 않는다. 실제 절감은 모든 provider 응답 usage와 요약·재조회 호출을 포함해 별도로 판정한다.

### 저장된 빈 사용자 메시지 정리 (2026-10-04)

- `chat_threads`에서 `role: user`, `content: ""`인 메시지 중 `id`·`role`·`content`·`createdAt`·`metadata` 외의 필드가 없는 항목만 일회성 마이그레이션으로 제거한다. 이미지·parts·첨부·도구 정보나 알 수 없는 payload 필드가 있으면 보존한다. null·배열·공백 content까지 삭제 범위를 확대하지 않는다.
- 남은 메시지의 내용·순서와 thread의 `updated_at`을 보존한다. 불변 기억 evidence와 실패한 run 기록은 수정하지 않는다. 정리 SQL은 반복 적용해도 결과가 같다.
- 실행 중인 구버전 서버의 DB에는 SQLite backup으로 복구본을 만든 뒤 같은 SQL을 트랜잭션으로 직접 적용한다. 새 빌드보다 앞서 DB 버전을 올려 구버전 재시작을 막지 않도록 `user_version`은 유지하며, 새 코드의 다음 시작에서 정규 마이그레이션이 버전을 갱신한다.

### 중단된 과거 도구 호출의 재전송 방지 (2026-10-04)

- 저장된 도구 호출의 `arguments`가 JSON 객체로 해석되지 않으면 다음 모델 요청의 이력에서 해당 호출과 연결된 도구 결과를 제외한다. 중단된 문자열을 `{}`로 바꾸거나 도구를 다시 실행하지 않는다. 같은 메시지의 정상 호출과 본문은 보존한다.
- 이 처리는 기존 이력 compaction 경계에서 수행한다. 저장된 채팅과 기억 evidence는 수정하지 않으며 DB 마이그레이션으로 삭제하지 않는다.
- LM Studio에 같은 짧은 이력을 전송한 대조 실험에서 끊긴 JSON 인수는 HTML HTTP 500, 완성된 JSON 인수는 HTTP 200이었다. 모델 목록 조회나 추론 강도 정보의 부재로 발생한 오류로 분류하지 않는다.

### 빈 사용자 텍스트의 재유입 방지 (2026-10-05)

- 기존 일회성 마이그레이션만으로는 이후 저장된 빈 사용자 메시지를 막지 못한다. `role: user`, `content: ""`이고 id·createdAt·metadata 외의 추가 payload가 없는 메시지는 새 요청에서 거절하고, SQLite 저장과 매 모델 요청의 전송 이력에서도 제외한다.
- 텍스트가 없는 assistant 도구 호출, tool 결과, 이미지·추가 payload가 있는 사용자 메시지는 보존한다. 저장 필터는 TanStack의 전체 이력 교체·메시지 ID·순서 계약을 유지하며, 전송 필터는 canonical 이력과 요약 인덱스를 변경하지 않는다.

### History pagination의 실제 SDK 저장소 연결 (2026-10-07)

- 앱의 `ChatState`는 기존 `Database` 소유자를 받는 `ownedSqliteChatPersistence`로 연결한다. 페이지 요청은 파생 group snapshot을 읽는 `MessagePage`를 반환하고 모델 컨텍스트와 명시적 전체 기록 조회는 원본을 유지한다.
- 원본 upsert와 파생 group 교체는 기존 `Database.atomic`으로 함께 저장한다. UI ID 충돌 때문에 정상 원본 저장을 거부하지 않고 파생 뷰를 not-ready로 유지한다. 다른 SQL 실패는 원본과 파생 뷰를 함께 rollback한다.
- 별도 runtime/SQLite 연결을 만들지 않는다. SDK·동기 SQLite 경계에서만 native 호출을 사용한다. 시작 시 미준비 기록과 실제로 새로 materialize된 import만 명시적으로 backfill하며 일반 초기/과거 페이지의 stale 처리는 전체 JSON fallback으로 바꾸지 않는다.
- SDK의 `pageSize + 1` overscan 및 retained UI ID cursor 교체를 유지한다. legacy 파생 ID는 기존 hydration의 `stored:thread:ordinal`과 맞추고 원본 ID·본문·metadata는 바꾸지 않는다.
- 첫 전달과 과거 페이지는 50개 대신 20개 UI 메시지로 요청한다. 전체 원본과 과거 페이지 접근은 유지한다. 이 응답량 감소를 동일 데이터 조건의 독립 hydration·render 비용 개선으로 계산하지 않는다.
- 실제 SDK 통합 회귀 통과와 전체 목표 완료를 구분한다. 응답 bytes·cold/backfill·writer blocking·릴리즈 전체 migration/opener·UI 비용의 독립 측정은 별도 완료 기준이다.

### History 파생 저장의 증분 갱신과 측정 한계 (2026-10-07)

- 실측에서 발견한 저장 비용 증가를 읽기 개선에 묻어 두지 않는다. SDK가 이미 보유한 typed model snapshot은 원본 직렬화에 쓴 동일 배열을 파생 저장에도 전달해 재파싱을 피한다. startup/import의 외부 JSON 검증·디코딩은 유지한다.
- 파생 group은 ordinal/UI-ID metadata로 이동·tail을 정리한 뒤 동일 JSON은 SQL INSERT 전에 제외하고 변경된 행만 갱신한다. 원본/파생/발행은 기존 transaction 안에 유지한다. full snapshot 직렬화·group 순회 자체는 여전히 수행하므로 O(changed-groups) 알고리즘으로 보고하지 않는다.
- non-STRICT SQLite의 손상된 fractional ordinal이 정상 원본 저장을 막지 않도록 disposable 행을 metadata decode 전에 제거하고 원본에서 복원한다. 조회 중 전체 transcript fallback이나 원본 수정으로 복구하지 않는다.
- 0.0.13의 실제 opener·전체 30 migration으로 만든 임시 DB에서 파생 backfill, 원본과 글로벌 version 보존, projection rollback, 원본 opener 재개방 및 3값 writer를 검증한다. 공유된 현재 Effect 설치본에서의 릴리즈 소스 검증과 출시 binary 실행을 구분한다.

### History pagination의 호환 기준과 UI 경계 (2026-10-07)

- 이번 개선의 릴리즈 하위호환 기준은 사용자가 지정한 `0.0.13`이다. 실험용이며 빌드 실패한 `0.0.14-canary1`은 제외한다. 실제 0.0.13 원본에서 확인한 3컬럼 `chat_threads` 및 writer 계약을 유지하고, 원본 transcript와 모델 컨텍스트를 파생 데이터로 대체하거나 자르지 않는다.
- 저장소 page 단위는 SDK의 UI 변환 경계를 따른다. linked tool result와 assistant segment가 현재 assistant에 병합되므로 raw message 개수만 제한하는 방식은 pagination 완료로 인정하지 않는다. 경계용 `history-groups.ts`를 추가하고 실제 SDK 전체 변환과 각 page split 결과를 대조한다.
- id 없는 legacy 메시지에는 projection에서만 결정적인 thread/index ID를 부여한다. 원본에 ID를 써넣지 않는다. 파생 저장소 연결·동시 쓰기·cursor 및 release backfill/rollback 전체 검증은 helper 테스트와 별개로 수행해야 한다.

### History 파생 저장소 전환 계약 (2026-10-07)

- 원본 `chat_threads`의 컬럼과 글로벌 `user_version`을 바꾸지 않는 disposable projection으로 구현한다. format 버전은 별도 metadata에 둔다. 다른 기능의 migration이나 downgrade를 이 rollback으로 우회하지 않는다.
- projection은 UI group ordinal 및 UI-ID unique index로 조회한다. 최신/과거 page는 해당 group JSON만 읽고, 이전 page 존재 여부는 payload 없는 EXISTS 쿼리로 확인한다.
- reader는 readiness·cursor 유효성·page payload·이전 page 여부를 한 SQLite statement의 동일 snapshot에서 읽는다. 별도 check/read 사이의 쓰기로 상태가 엇갈리지 않도록 한다. 준비되지 않음·알 수 없는 cursor·정상 empty/end page는 payload 없는 state row로 구분하고, adapter 경계에서 검증·처리한다. materialize와 정렬은 요청한 page 범위에만 한정한다.
- reader의 의존성은 Effect Context/Layer로 연결하고 기존 Database 연결을 빌린다. 별도 DB 연결·runtime·백그라운드 작업을 reader에 만들지 않는다. 요청과 DB 행은 Schema로 검증하고 준비 안 됨·알 수 없는 cursor·정상 page를 태그로 구분한다. 저장소 오류나 손상된 행을 빈 기록으로 바꾸지 않으며 오류에는 안전한 단계/reason만 담는다. 선택된 model JSON의 디코딩과 인가는 SDK/HTTP 경계에서 유지한다.
- 이전 릴리즈 writer를 포함해 transcript insert/update가 projection readiness를 무효화하고 delete가 파생 데이터를 정리한다. 준비되지 않은 기록을 page read 중 전체 파싱해 숨겨서 복구하지 않는다. 별도 backfill/준비 경로에서 원본 snapshot과 파생 데이터를 원자적으로 발행하며 오류·충돌을 명시적으로 처리한다.
- backfill은 준비에 사용한 원본 JSON과 현재 원본이 일치할 때만 조건부 발행한다. timestamp만 비교하지 않는다. staging에서 readiness 해제·group 교체·조건부 발행을 한 savepoint에 묶고, 원본 변경/삭제로 발행이 거부되면 staging 전체를 rollback해 더 최신의 ready projection을 보존한다. 원본과 group을 함께 저장하는 modern writer의 무조건 발행 SQL을 backfill에서 재사용하지 않는다.
- 준비된 projection 발행은 기존 Database.atomic을 소유자로 사용한다. 파생 스키마 설치와 발행에 새 transaction manager/DB/runtime를 만들지 않는다. 원본 비교가 거부되면 native 동기 callback 경계에서 typed SourceChanged로 owner rollback을 일으킨 뒤 해당 reason만 명시적인 결과로 회복한다. 다른 SQL 실패는 typed failure로 전파한다. publisher의 JSON-array 검증은 SDK model codec이나 원본/group 동등성 검증을 대체하지 않으므로 검증된 grouping producer에서만 사용한다.
- owner atomic의 COMMIT 실패도 원본 실패와 transaction 상태를 보존해야 한다. outer/nested 구분을 실행 전에 고정하고 depth는 finally에서 한 번만 줄인다. 중첩 callback 실패는 해당 savepoint로 rollback한 뒤 release하여 outer 작업을 보존한다. 지연 FK COMMIT 실패·후속 transaction·중첩 작업 보존을 실제 SQLite로 회귀 검증한다.
- rollback은 projection trigger/table만 제거한다. 운영 adapter 적용 전에 preparation 정책, snapshot consistency, 실제 릴리즈 upgrade/rollback 및 별도 응답량·조회량 검증을 완료해야 한다. 메모리 SQL 테스트만으로 운영 pagination 완료를 주장하지 않는다.

### SDK 실행 Fiber와 응답 연결의 수명 (2026-10-07)

- 채팅의 SDK 스트림 소비와 RRSI 실험 실행은 서비스 Scope에 속한 실제 실행 Fiber가 소유한다. AbortController는 SDK 경계에만 두며, Fiber 중단을 SDK 신호로 전달한 뒤 iterator·평가기 정리를 기다린다.
- HTTP 응답 연결 종료는 실행 취소가 아니다. SDK의 durable producer 계약을 유지하며, 제한된 Queue를 통해 전달한 최종 프레임을 로그에 남겨 재연결할 수 있게 한다. 명시적 취소와 서비스 종료는 실행을 중단한다.
- 워커 실행의 정리 신호와 최종 오류 프레임의 전달 신호를 분리한다. 전달 취소는 실행으로 전파하지만 실행 정리가 전달을 취소하지 않는다. 세션의 실행 점유와 모델 계정은 실제 실행 정리가 끝난 뒤 반납한다.
- RRSI의 이미지 확인·모델·평가기 경계는 주입 가능한 Effect 서비스로 분리하고, 테스트는 모듈 모킹 없이 실제 서비스의 Fiber 수명과 정리 순서를 검증한다.
- 채팅 실행 결과와 실행 점유 추적은 내부에서 Effect Stream으로 합성한다. Stream의 typed error를 유지하고 계정·실행 자원 해제는 `Stream.ensuring`으로 연결한다. SDK SSE 응답을 만드는 지점에서만 AsyncIterable로 변환하며, SDK durable producer의 재연결 계약을 유지한다.

### History projection의 반복 assistant ID (2026-10-08)

- 같은 assistant 그룹에서 반복되는 원본 ID는 projection 뷰에서만 `${assistantId}-segment-history-${modelOrdinal}`로 변환한다. SDK의 segment 합치기를 이용하여 도구 호출·결과·후속 텍스트의 순서와 하나의 UI cursor를 유지한다.
- chat_threads 원본, 모델 컨텍스트와 실시간 스트림 ID는 변경하지 않는다. 명시적 원본 ID가 서로 다른 assistant 그룹이나 사용자 메시지에서 충돌하거나 생성한 segment ID와 명시적 ID가 충돌하면 기존 id-collision 오류를 유지한다.
- ID가 없는 메시지는 기본 `stored:${threadId}:${modelOrdinal}`을 유지하되 명시적 ID와 충돌하면 예약되지 않은 첫 `:fallback:${n}` 접미사를 선택한다. 이미 projection에 발행된 fallback cursor는 재사용하며, 새 명시적 ID가 그 cursor와 충돌하면 cursor를 바꾸거나 서로 다른 답변을 합치지 않고 오류를 유지한다. ID 조회 컬렉션의 키는 문자열 ID와 숫자 ordinal이다.
- 기존 미준비 projection은 수정된 초기화 경로에서 준비한다. 페이지 읽기에 전체 원본 파싱이나 자동 backfill을 추가하지 않는다.
- `stored:` 형식만으로 합성 cursor의 소유자를 판단하지 않는다. assistant에 연결되는 tool 결과는 독립 UI cursor를 갖지 않으므로, 해당 tool의 원본 ordinal을 가리키는 다른 명시적 cursor를 합성 cursor로 재사용하거나 충돌로 거부하지 않는다. 연결된 tool의 fallback은 명시적 ID를 피해서 생성하고 assistant cursor와 toolCallId 연결을 보존한다.

### 직전 답변 run의 도구 결과 유지 (2026-10-12)

> 일부 대체됨: 답한 도구 결과를 포인터로 바꾸는 일은 이제 다시 계산하는 요청에서만 한다. 앞 요청에 이어 붙이는 동안은 다음 run이 답한 뒤에도 원문으로 간다("모델 요청은 앞 요청에 새 메시지만 붙여 보낸다", 2026-11-08).

- "요청 구성, compact와 프롬프트 캐시"(2026-09-21)에서 완료된 run의 도구 결과를 다음 요청부터 포인터로 바꾸던 규칙을 한 run 늦춘다. 가장 최근에 답한 사용자 턴의 도구 결과는 원문으로 보내고, 그 뒤 run이 답을 마친 다음 요청부터 포인터로 바꾼다.
  - 다음 질문은 대개 방금 run이 읽은 내용에 관한 것이라, 바로 포인터로 바꾸면 모델이 같은 결과를 도구로 다시 읽는 왕복이 생겼다.
  - 바뀌는 시점이 늦어질 뿐 각 도구 결과는 여전히 한 번만 바뀌므로 그 앞의 요청 prefix는 캐시에 남는다. 결과 크기에 따라 원문 유지를 나누지 않는다. 모든 과거 도구 결과에 같은 규칙이 적용돼야 모델이 보는 기록이 일관된다.
- 명시적 `/compact`는 지금처럼 답한 도구 결과를 모두 포인터로 바꾼다.

### 세션 dispatch는 표에 영속으로 저장한다 (2026-11-13)

- `notify_session`은 같은 프로젝트의 다른 채팅 대화에 내용을 전달하는 읽기 성격 도구다. 대상 검증(자기 자신·없는 세션·다른 프로젝트·BTW·report 대화 거절)을 통과하면 `session_dispatches` 표에 한 행을 waiting으로 쓴다. 앱이 대화를 열 때 그 표를 읽어 알림으로 만든다. 메시지는 행에 영속으로 남으므로 쓴 run이 끊겨도 전달 기회가 남는다.
- 대상은 `sessions` 행 중 프로젝트가 같은 다른 대화뿐이다. BTW 스레드와 run의 서브에이전트 thread는 `sessions` 행이 아니므로 같은 검증으로 거절된다. 거절은 타입 있는 오류(`NotifyTargetRejected`, 사유 `self_target`·`unknown_target`·`other_project`)로 돌려주고 아무 행도 쓰지 않는다.
- 도구는 메인 채팅 run의 공용 도구 목록에만 둔다. 읽기 전용 워크플로 단계와 report 세션의 도구 목록에는 없고, 승인 게이트(`gatedToolNames`) 대상도 아니다. 내용만 전달하는 읽기 성격 호출이며, 쓰는 행은 이 도구의 소유 저장소(`session_dispatches`)로 좁혀져 있다.
- 프로그램(`run_code`·ts 스킬)에서도 부를 수 있다(`programCallable` = true, "모델이 쓴 TypeScript로 도구를 묶어 부른다"의 표). run을 조종하는 도구가 아니라 내용을 전달하는 호출이고, 파일 도구들과 같은 근거다. 프로그램 호출은 모델이 직접 부를 때와 같은 도구 핸들러를 쓰므로 대상 검증과 거절 기록도 그대로 적용된다.
- 표는 마이그레이션의 다음 빈 스키마 번호로 additive 추가한다. 열은 id, project_id, from_session_id, from_run_id, to_session_id, body, state(waiting|delivered), delivered_run_id, created_at, delivered_at이다. state는 전달 여부만 나타내고, 전달 기록은 `deliver`가 state와 delivered_run_id·delivered_at을 한 번만 바꾼다.

### 대상 세션의 다음 run에 전달한다 (2026-11-13)

- 대기 dispatch는 세션의 다음 run이 운영 알림으로 받는다(task-notifications의 소비 계약과 같다). run이 모델을 부르기 전에 대상 세션의 waiting dispatch를 `consume`으로 가져오고(claim이 어떤 run이 전달하는지 run id로 표시), 오케스트레이터 메시지(notifications의 형식, "사용자 지시나 승인이 아님"을 명시)로 다음 모델 호출 전에 대화에 합친다.
- 소비는 `session_dispatch_claims` 표에 claim으로 표시한다. `session_dispatches`의 CHECK 제약(`(state='delivered') = (delivered_run_id IS NOT NULL)`) 때문에 state를 waiting으로 둔 채 delivered_run_id로 소비를 표시할 수 없어, 별도 표로 소비 마커를 둔다. claim은 dispatch마다 하나이므로 같은 run이 두 번 받지 않고 다른 run이 가로채지도 않는다. 표는 마이그레이션의 다음 빈 스키마 번호로 additive 추가한다.
- run이 실패·취소로 끝나면 `release`가 claim을 지워 다시 waiting이 된다. run이 완료·승인 대기 중단(interrupted)으로 끝나면 `deliverClaimed`가 claim했던 행을 delivered로 표시하고 claim을 지운다. 프로세스가 마무리 없이 죽어 claim이 남으면, 저장소를 열 때 완료·interrupted run의 claim은 delivered로 마쳐 주고 나머지는 지운다(Work Trace 시작 복구와 같은 가정: 이 싱글톤이 만들어질 때 현재 프로세스의 run은 없다).
- 사용자가 세션의 알림을 끈 경우(parent_notification_holds와 같은 조건) `consume`은 아무 dispatch도 돌려주지 않고, 행은 대기로 남아 나중 run이 받는다. 보류 조건의 판정은 dispatch 저장소가 직접 읽는다(`parent_notification_holds`를 저장소의 `consume`이 확인한다). 세션에 대기 dispatch만 있으면 run을 자동으로 기동하지 않는다: 자동 후속(`notifications.untold`)은 알림만 보고, dispatch는 알림 대상이 아니므로 깨우는 원인이 되지 않는다. dispatch가 전달되는 때는 대상 세션의 run이 어떤 이유로든 시작될 때뿐다. run에서의 운영 메시지 전달과 chat.ts 연결은 후속 카드가 붙인다.
- 연결한 카드(2026-11-13): `chat.ts`는 run마다 `dispatchNotifications`(`agent/dispatch-notifications.ts`)를 만들고 그 `hookFor(sessionId, runId)`를 run 훅 목록에 `notifications.hookFor` 바로 다음에 둔다. 이 run이 소비한 dispatch는 run이 실패·취소로 끝나면 hook의 `ended`가 `release`로 waiting 되돌리고, 완료·interrupted면 `deliverClaimed`로 마무리한다. 소비 자체는 run의 첫 모델 호출 전 `joining`에서 일어난다. 자동 기동은 여전히 없다: 알림 후속 루프의 기동 조건은 `notifications.untold`(알림)뿐이고, 대기 dispatch만 있는 세션은 어떤 코드 경로도 run을 깨우지 않는다. dispatch 전달은 이미 시작된 run의 run id로만 일어난다.
- `consume`·`release`·`deliverClaimed`는 소비와 해제만 한다. `release`는 claim 행만 지우고 dispatch 행의 delivered_run_id·delivered_at은 건드리지 않는다 — 소비된 행은 아직 전달되지 않았으므로 두 필드는 null이다. delivered 표시는 `deliver`·`deliverClaimed`만 하고, `deliverClaimed`는 run이 claim했던 dispatch만 마무리한다.

## Goal·Workflow·Durable 실행

### Work Trace 실행 경계 (2026-09-20)

- TanStack `chat_runs`는 SDK의 run·interrupt·durable-run 계약에 그대로 사용한다. Task의 여러 실행과 재개 계보는 별도 앱 소유 `agent_run_attempts`로 저장하고 `chat_run_id`로 연결한다.
- 연결이 끊겨도 producer가 살아 있으면 같은 run에 다시 붙는다. 서버 재시작 등으로 continuation이 소실되면 원 Task 아래 새 attempt와 child run을 만들어 transcript/checkpoint에서 논리적으로 이어간다. 두 동작을 모두 "resume"으로 숨기지 않는다.
- 완료가 확인된 tool result만 논리적 재개에 재사용한다. 실행 여부가 불명확한 비멱등 tool과 이전 attempt의 pending approval은 자동으로 계속하지 않는다.
- Work Trace는 부모 chat stream과 독립된 session-scoped SSE로 전달한다. SQLite event store를 원본으로 삼고, 기존 SSE offset/rejoin 패턴을 재사용해 프로세스 재시작 뒤에도 replay한다.
- 세부 계약과 구현 불변식은 [Work Trace 런타임 계약](./work-trace-runtime-contract.md)에 기록한다.
- 수정(2026-10-21): checkpoint로 이어가기를 없앴다. 새 attempt는 같은 thread의 transcript를 보고 task를 다시 실행한다. 아래 "Work Trace 축소와 heartbeat·fatal 기록 (2026-10-21)"을 따른다.

### 승인된 Plan의 서버 자동 진행 (2026-10-02)

- Execute의 응답 종료는 Plan 완료와 구분한다. 서버가 미완료 구현과 Verify를 다음 실행으로 이어가며, 브라우저는 검증 턴을 따로 시작하지 않는다. 후속 실행은 이미 승인한 범위 안에서 현재 Goal·Plan 버전과 직전 완료 run을 다시 확인한다. 사용자 발화나 새 승인으로 기록하지 않는다.
- 사용자 결정·권한 대기·외부 의존성·반복 실패는 구체적 이유와 근거를 가진 blocker로 저장하고 화면에 표시한다. 직접 수행할 조사·준비·검토가 남았다는 이유로 멈추지 않는다. 두 턴 연속 새 진행 근거나 완료 단계가 없으면 자동 진행을 중단한다. 중복 근거와 갱신 시각은 진전으로 세지 않는다.
- 사용자 취소·일시 중지·계획 변경·실행 실패·승인 대기는 자동 재실행하지 않는다. 대기 중인 사용자 메시지가 우선한다. 재시작에서는 영속화된 정상 완료 뒤의 후속 실행만 재개하며, 진행 중이거나 결과가 불확실한 run은 재생하지 않는다.
- 검증 실패는 Execute에서 실제로 수정하고 새 근거와 not_run 검증 상태를 기록한 뒤 다시 Verify로 보낸다. 기존 metadata 저장소에 자동 진행 상태를 보관해 별도 DB 마이그레이션은 추가하지 않는다.
- 수정(2026-10-13): 서버 재시작으로 끊긴 Goal run은 다시 켜질 때 정상 종료와 같은 규칙으로 정리한다. durable 실행을 실패로 닫고 자동 진행 상태를 멈춘다. 끊긴 run은 재생하지 않는다.
- 수정(2026-10-13): 도구를 하나도 실행하지 않고 실패·취소된 run은 다음 run을 막지 않는다. 사용자가 이어서 보내면 새 run이 남은 단계부터 진행한다. owner 도구 호출은 실행 전에 장부에 예약되므로 이런 run은 반복될 외부 변경이 없다. middleware·routed persistence는 owner 내부 기록이라 도구 실행으로 세지 않는다. 도구를 실행한 run은 그 도구가 성공했어도 다음 run이 반복할 수 있어 계속 막는다. 이 경우의 사용자 확인 후 계속은 별도로 다룬다.
- 수정(2026-10-13): 도구를 실행한 실패·취소 run도 다음 run이 모르고 반복할 일이 없으면 막지 않는다. 조건은 실행한 도구가 모두 `succeeded`이고, 읽기 전용(`readOnlyToolNames`)이 아닌 도구마다 `tool_result` 노드가 세션 기록에 있는 것이다. 다음 run은 그 기록을 보고 판단하는 새 턴이며 재생하지 않는다. 도구 승인(`toolAuthorize`)만 있고 실행이 없던 호출은 아무것도 하지 않았으므로 막지 않는다. ledger의 `succeeded`만으로는 부족하다. 도구 단계가 끝나 노드를 쓰기 전에 서버가 내려가면 성공한 도구가 기록에 없을 수 있다. 실제로 2026-10-12 재시작에서 마지막 `read_tool_result`가 이렇게 빠졌다. 기록 없는 쓰기 도구, `pending`·`uncertain` 도구, 이름 없는 작업이 남은 run은 계속 막는다. uncertain 읽기는 기존 read recovery로만 푼다. 판정은 입장 시 `nodes_tool_result_call` 인덱스로 한다. owner ledger의 새 side-effect 예약도 같은 run을 미해결로 세지 않는다. 그렇지 않으면 입장은 통과해도 끊긴 run에 남은 middleware 기록 때문에 첫 도구가 거부된다.
- 수정(2026-10-14): 그래도 남는 미해결 run은 사용자가 확인하고 이어갈 수 있다. 이전에는 운영자 API와 백업 확인 절차로만 풀 수 있었고, 화면은 일반 오류만 보여서 Goal 전체가 멈췄다.
  - run state의 `uncertainRuns`가 막고 있는 run과, 결과를 알 수 없는 도구(이름, 비밀을 가린 호출, 상태 `pending`·`uncertain`·`rejected`·`unrecorded`)를 보여준다. 채팅 화면에 "확인했어요, 이어서 진행" 버튼을 둔다.
  - 확인은 `workflow_uncertain_acknowledgements`에 run별로 남는다. 입장(`previous`·`unresolved`), 채팅 요청의 같은 검사, 새 Goal 전환 검사가 확인한 run을 미해결로 세지 않는다. 그 run의 도구는 재생하지 않고, 다음 턴은 기록을 보고 판단하는 새 run이다. 확인한 run은 완료 근거가 되지 않는다(완료된 run만 근거).
  - 사용자가 본 목록과 지금 목록이 다르면 거절하고 새 목록을 보여준다. 세션에서 run이나 durable Goal 실행이 진행 중이거나 백그라운드 작업이 있으면 거절한다. 사용자가 확인한 것보다 많은 것을 넘기지 않기 위해서다.
  - 운영자 read recovery는 그대로 둔다. 바인딩 없는 실패 run이 새 Goal 전환을 막는 경우는 이 확인으로 풀리지 않는다.
  - (2026-12-04 대체, 계획 054) "끊긴 실행은 사람에게 묻지 않고 이어 간다"로 이 확인 버튼과 결과 모르는 run의 거절을 없앴다.

### 잘못된 성공 거르기 (2026-10-14)

- Goal 완료 근거는 원래 같은 run의 `ok` `tool_result` 노드를 요구한다. 모델이 근거 없이 "완료"라고 하는 것은 이미 근거가 되지 않는다.
- 셸 명령이 성공하지 않은 결과(`status`가 `failed`·`timed_out`·`cancelled`, 0이 아닌 종료 코드 포함)와 끝나지 못한 외부 에이전트 결과(`failed`·`cancelled`·`disconnected`·`unavailable`)는 `ok: false`로 기록한다. 도구 호출 자체는 돌아왔어도 맡은 일이 성공하지 않았기 때문이다. 다시 불러온 대화에서도 실패로 보인다.
- 백그라운드 접수 응답(`taskId`가 있고 `status`가 `completed`·`succeeded`가 아닌 결과)은 완료 근거로 받지 않는다. 접수는 일이 끝났다는 뜻이 아니다. 끝난 결과는 `get_background_result`나 `get_subagent_report`로 읽은 노드로 제시해야 한다.
- 쓰기 도구는 기대 sha256이 맞아야 바꾸고 프로젝트 범위를 벗어나지 않는다. 성공한 쓰기 결과는 그대로 근거로 쓴다.

### 개발 빌더와 full-loop worker 소스 (2026-10-03)

- Goal 네이티브 artifact 생성에 사용하는 Vite는 checkout의 설치된 패키지에서 필요할 때 로드한다. 서버·SEA 번들에 Vite와 선택적 devtools·tsx·esbuild 의존성을 포함하지 않는다. 네이티브 entry도 번들 위치가 아닌 memory-agent 패키지의 원본 경로로 해석한다. 독립 실행 파일의 네이티브 artifact 생성 지원은 별도 검증 범위다.
- full-loop worker·codec·RPC client 원본은 TypeScript로 관리한다. Node 26의 타입 제거로 실행할 수 있는 문법만 사용하고, Goal 스냅샷과 런타임 패키징은 세 파일 및 형제 import를 그대로 보존한다. codec의 태그·재귀 값과 RPC 요청·응답·대기열을 타입으로 표현한다. SDK의 동적 hook·값 복원 경계는 기존 동작을 유지한다.
- (2026-10-27 대체) native Goal 구현과 full-loop worker·codec·RPC client를 지웠다. 아래 "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)".

### 개발 요청의 백엔드 빌드 고정 (2026-10-03)

- 사용자의 요청에 따라 소스 변경 감지만으로 모든 mutation을 선제 차단하던 개발 프록시 동작을 제거한다. 프록시는 실행 중인 백엔드의 빌드 ID를 사용한다. 백엔드의 새 코드는 빌드·재시작 후 적용하며 진행 중인 Goal의 코드를 강제 교체하지 않는다.
- 5180 직접 접속에서도 클라이언트에 빌드 시 포함된 ID를 같은 origin의 `/api/` 요청에 전달한다. 다른 origin에는 전달하지 않고 거부된 mutation을 자동 재시도하지 않는다. 실제 빌드 불일치의 409, 종료 중 503, owner lock과 인증·인가 gate는 유지한다.
- `backend_restart_required`는 소스 변경을 확인한 결과가 아니므로 배너에서 코드 변경을 단정하지 않는다. 저장된 Goal v2·Plan v13·실행 근거는 기존 세션에서 재사용한다.

### 실행 중 명시적 Goal 변경 동기화 (2026-10-06)

- Execute와 Verify에서도 `update_goal`을 제공한다. 사용자가 명시적으로 변경한 구현 범위·제약·제외 항목은 에이전트가 canonical Goal에 반영하며, 수정 가능한 artifact를 외부 의존성으로 보고하거나 확인되지 않은 Goal 편집 UI를 요구하지 않는다. 단순 재개 요청은 제약 해제 승인이 아니다.
- Execute/Verify에서 Goal을 수정하면 즉시 Plan으로 돌아간다. 기존 Plan과 근거는 보존하되 새 Goal 버전에 맞춰 Plan을 동기화하고 실행 확인을 받기 전에는 이전 실행 턴의 progress를 허용하지 않는다. Goal 변경은 권한·완료 증거·실행 세대 고정을 우회하지 않는다.

### Plan step 의존성 기반 스케줄링 (2026-10-13)

- `PlanStep.dependsOn`을 실행 순서 판단에 쓴다. `update_plan`은 중복 step ID, 존재하지 않는 step 참조, 자기 참조, 순환을 `PlanDependenciesRejected`(문제별 리터럴 태그 목록)로 거부하고 아무것도 저장하지 않는다. 모델은 문제 목록을 받아 Plan을 고쳐 다시 저장한다.
- Ready step은 `pending`이면서 모든 의존 step이 `completed`인 step이다. 검증 전에 저장된 Plan은 읽기 시 거부하지 않는다. 존재하지 않는 참조와 자기 참조는 순서 정보가 없으므로 무시하고, 저장된 순환은 Ready가 되지 않아 교착으로 드러난다. Execute 프롬프트는 각 의존 step의 상태, Ready 목록, 저장된 의존성 문제를 보여 준다.
- blocked step이 있어도 Ready 또는 `in_progress` step이 남으면 서버 자동 진행을 계속한다. 이전에는 blocked step 하나로 이유 기록 없이 멈췄다. 미완료 step이 남았는데 Ready와 `in_progress`가 모두 없으면 run 종료 시 서버가 `dependency_stalled` blocker로 정지하고, 어떤 step이 어떤 blocked·미완료 step을 기다리는지 사슬을 근거로 저장한다. blocked step 자체의 상태와 근거는 그대로 화면에 표시된다.
- `dependency_stalled`는 서버만 기록한다. `record_workflow_blocker` 입력에는 노출하지 않는다. 구조적 교착은 서버가 Plan 상태만으로 결정적으로 판정할 수 있고, 의존 관계가 잘못된 의미상 교착은 모델이 `update_plan`으로 dependsOn을 고쳐 해결해야 하므로 모델에 blocker 출구를 주지 않는다. 다음 턴 프롬프트에는 진행 불가 사슬을 보여 준다.
- 서브에이전트 자동 배정, WIP 제한, 칸반 UI, DurableQueue는 이 단계의 범위가 아니다.

### Configurable dev and Goal settlement boundaries (2026-10-10)

- Dev accepts CLI backend/web ports, storage and manifest paths, with CLI values taking precedence over environment defaults. Readiness requires the matching build ID and `status: ready`; frontend HMR remains enabled and backend changes require an explicit rebuild/restart. Isolated verification uses temporary storage and alternate ports, leaving existing servers and user sessions alone.
- Goal source generation identifies both the Goal and worker build bytes. The separate worker hash verifies bytes; identical worker builds in different Goals must not collide with the database's globally unique generation constraint. Previously saved content-hash pins remain verifiable and are not rewritten.
- New-Goal intent admission excludes only the calling run's pending RPC; uncertain effects remain refused. Applying the intent after termination rechecks all owner receipts without that exclusion.
- Criterion mappings from a running recorder are proposals, not completion snapshots. Only after successful SDK and durable Goal settlement does the owner revalidate versions, node ownership/success, dispatch identity and all operation receipts to publish completion evidence. Failed or uncertain runs cannot complete the Goal. (2026-10-27: dispatch identity is no longer required; see "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)".)
- Worker approval continuation requires owner persistence. The SDK validates the stored complete interrupt batch and original response schemas; only its owner-validated approval Map authorizes pending calls. A resolved pause is distinct from a crash and does not replay completed tools or fabricate success for the interrupted run.
- A definite read-tool error crosses the RPC as a tagged failed result and retains `ok: false`; it does not become an uncertain side effect. Write/provider failures still use the conservative uncertainty gate.
- (2026-10-27 대체) Goal worker를 지워 worker 세대 식별, worker 승인 재개, RPC의 읽기 실패 전달은 없어졌다. 읽기 실패를 `succeeded`로 적는 규칙은 새 loop의 도구 장부가 이어받고, 바꾸기 전에 거절한 쓰기도 `succeeded`로 적는다. "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)".
- Native SQLite read sessions close explicitly before worker teardown. The owner awaits a close acknowledgement before termination, with a bounded fallback for a failed worker. This makes SQLite and N-API resource lifetime explicit across runtime reopen. Scope-owned test runtimes close before temporary storage is removed. Parallel and serial stress runs still produced a SQLite WAL/SHM SIGBUS on macOS; this lifetime change alone is not evidence that the crash is resolved. The same-process Node SQLite/bundled rusqlite boundary requires further review; do not bypass locking or WAL visibility to force a green test.
- Existing Effect diagnostic severity remains unchanged. Approved unstable API use is inventoried separately from ordinary TypeScript errors; it is not reported as a passing configured type check.

### Effect execution admission and safe observability (2026-10-10)

- (2026-10-27 대체) `worker` gate와 `CONTEXT_AGENT_WORKER_*` 설정은 Goal worker와 함께 지웠다. 남은 gate는 workflow, model, tool이다. "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)".
- One process-scoped `ExecutionAdmission` service owns separate workflow, worker, model and tool gates. Each gate uses an active `Semaphore` plus a total-admitted `Semaphore`, so active work and queued waiters are both bounded. Configuration is validated from `CONTEXT_AGENT_{WORKFLOW,WORKER,MODEL,TOOL}_{CONCURRENCY,QUEUE_CAPACITY}`; invalid values fail Layer construction.
- (2026-10-14 대체) 대기열까지 꽉 차도 바로 실패하지 않는다. 호출자는 지터를 둔 지수 백오프(50ms에서 시작해 최대 2초 간격)로 다시 시도한다. 이미 실행 중인 일(worker, 모델 호출, 도구, 실행 중 provider 재시도 대기)은 살아 있는 동안 계속 기다리고, 취소되면 기다림도 끝난다. 사용자의 요청이 기다리는 새 Goal 실행 admission만 30초 뒤에 `ExecutionSaturated`로 실패해 HTTP 503 `goal_workflow_saturated`가 된다. 로컬 동시성 한도 때문에 이미 시작한 실행이 중간에 실패하면 안 되기 때문이다.
- A full queue fails immediately with typed `ExecutionSaturated`. Workflow admission maps this to HTTP 503 before issuing a worker capability; full-loop workers hold a worker permit for their Scope, model `next()` calls hold model permits, and owner tool implementations hold tool permits. Interruption and Scope finalization release both permits exactly once.
- Admission metrics expose only kind-tagged active, queued and saturation counts. Spans/logs contain kind, configured limits, queue depth and outcome; they do not include prompts, records, SQL, endpoints, capability tokens or credentials. Durable workflow execution IDs remain canonical derived hashes rather than raw session/run values.
- The owner workflow engine continues to own live executions in scoped `FiberMap`s, keyed by derived execution ID, which is deterministically bound to session/run/Goal/revision. `onlyIfMissing` rejects duplicate run/timer fibers, and Scope shutdown interrupts and joins them structurally.
- This migration adds no `Schedule` retry around workflow, model, tool, file, remote, or Goal-loop effects. Retrying an uncertain side effect remains forbidden. A future retry may be introduced only at an enumerated idempotent infrastructure boundary (database read/connect or pre-dispatch worker acquisition), with its stable key and exhaustion outcome documented first. (갱신: provider 요청 전 transport 실패 경계를 아래 "Provider 요청 전 transport 실패의 durable 재시도 경계 (2026-10-13)"에 추가했다.)

### Build-time native and Goal-worker artifacts (2026-10-10)

- `memory-agent#build` produces `dist/runtime/native.mjs`, a self-contained `full-loop-worker.mjs`, and a canonical manifest with full SHA-256 hashes. Application packaging schema-decodes that manifest, verifies both files, and copies those exact bytes; startup and first Goal requests do not invoke Vite or transpile TypeScript.
- The native artifact keeps the explicitly shared Effect/TanStack runtime imports and is evaluated from a scoped staging directory adjacent to the checkout/package runtime so those imports resolve to the owner's module identities. Its immutable bytes are copied once into owner storage under the artifact hash before an atomic Goal registration. Existing Goals load only their registered durable bytes, so a new application build cannot silently replace historical execution code.
- The full-loop worker is bundled except for `node:` imports. A new Goal copies the verified build artifact into its durable Goal pin and records a Goal-specific manifest. `sourceGeneration` hashes the Goal ID and worker hash; the worker SHA-256 separately verifies file integrity. Cold adoption validates saved bytes and manifest without reading current build inputs, including earlier content-hash generation pins. Worker leases still prevent registry disposal while an OS worker is active.
- Missing, malformed, corrupt, or mismatched manifests/artifacts are explicit startup or admission failures. There is no source-tree/SDK-tree capture, `.ts` worker fallback, runtime compiler, or legacy artifact fallback on these paths.
- (2026-10-27 대체) Goal worker와 native Goal 구현을 지워 `memory-agent#build`는 `vp pack`만 한다. `native.mjs`, `full-loop-worker.mjs`, manifest를 만들지 않고, packaging은 manifest를 검사하거나 복사하지 않으며 runtime `node_modules`에 `@tanstack/ai`를 넣지 않는다. 시작은 manifest를 읽지 않는다. Goal 저장소에 남은 artifact와 pin은 지우지 않는다. "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)".

### Durable approval, timer, and queue boundary (2026-10-10)

- Relayed subagent/external-agent permission waits are `RelayedApprovalExecution` Effect Workflows keyed by session, run, and random approval ID. The decision is a schema-typed `DurableDeferred`; answers are admitted only after the session/approval payload match, same-value duplicate completion is idempotent, and a conflicting duplicate is rejected.
- Approval timeout is a durable `DurableClock` branch in a persisted `DurableDeferred.raceAll`. The owner engine now resumes pending executions when their workflow registers after restart. Once either approval or timeout completes the workflow, still-scheduled loser clocks are removed and their scoped timer fibers are interrupted.
- Owner cancellation interrupts the bound workflow, removes it from the pending page view, and cancels its timer; it never turns cancellation into a durable denial. A process/layer restart without owner cancellation preserves and resumes the pending approval. No model, tool, file, remote API, or entire Goal loop is replayed to consume an answer automatically.
- No production `DurableQueue` is enabled in this migration step. The installed queue is at-least-once, typed handler failures complete rather than retry, crash after a side effect can redeliver, and dead letters require an explicit requeue operator path. Current candidate work either includes model/remote effects, already has a different owner/recovery contract, or lacks a proven stable idempotency key plus dead-letter procedure. A future post-commit derived task may adopt it only with those proofs, bounded attempts, observation, and manual requeue documented first.

### Provider 요청 전 transport 실패의 durable 재시도 경계 (2026-10-13)

- 2026-10-10 "Effect execution admission and safe observability"의 재시도 허용 경계에 **provider 요청이 전송되기 전이 확정된 transport 실패**를 추가한다. 연결 수립·DNS·TLS 등 요청 본문이 provider에 도달하지 않았음을 어댑터가 확정할 수 있는 실패만 해당한다.
- 요청 전송 이후의 실패, 일부 출력이나 tool call을 받은 뒤의 스트림 중단, 원인이 불명확한 실패는 이 경계에 포함하지 않는다. 이 경우는 기존 Work Trace 계약(2026-09-20)대로 재생하지 않고, 필요하면 새 attempt에서 논리적으로 이어간다. model·tool·Goal-loop 전체를 재실행하는 retry는 계속 금지한다.
- 전제: 현재 `SubscriptionStreamFailed`는 알려지지 않은 오류를 모두 `TransportUnavailable`로 변환하므로 요청 전 실패를 구분할 수 없다. reason을 요청 전 실패와 그 외로 나누기 전에는 재시도를 활성화하지 않는다. (갱신: 아래 "구독 provider 스트림 실패의 전송 단계 분류 (2026-10-13)"에서 나눴다. 재시도 대상은 `RequestNotSent`뿐이다.)
- 안정 키는 run attempt ID와 해당 attempt 안의 재시도 순번으로 구성한다. 현재 시각·랜덤 값·프로세스 로컬 카운터는 키에 쓰지 않는다.
- 대기 간격은 2초에서 시작해 2배씩 늘리고 한 번의 대기는 최대 30분으로 제한한다. jitter를 포함해 계산한 `retryAt`은 한 번만 계산해 영속화하고, replay에서 다시 계산하지 않는다. 대기는 `DurableClock`으로 수행하며 앱 재시작 후에도 복원되도록 `inMemoryThreshold: 0`을 사용한다.
- 소진 결과: 재시도 한도(총 경과 시간 또는 횟수)는 구현 시 이 항목에 수치로 기록한 뒤 활성화한다. 한도를 넘으면 실행 실패로 끝내지 않고 기존 blocker 경로(2026-10-02)로 정지해 이유와 근거를 표시한다. 사용자 취소·일시 중지는 대기 중인 재시도를 중단하며 자동 재개하지 않는다.
- 이 결정은 `DurableQueue` 보류(2026-10-10)를 바꾸지 않는다.
- 구현(2026-10-13): 재시도는 Goal 실행(full-loop worker)의 provider 호출에만 적용한다. 일반 채팅은 이어서 달성할 목적이 없으므로 제외한다. 실패를 바로 표시하고 사용자가 다시 보낸다.
- 구현: 재시도 범위는 owner의 모델 스트림 pull이다. `RequestNotSent`이고 어댑터의 `RUN_STARTED` 외 chunk가 worker에 하나도 가지 않았을 때만 같은 요청을 새 스트림으로 다시 보내고, 새 스트림의 `RUN_STARTED`는 건너뛴다. 그 외 실패, 소진, 취소는 원래 provider 실패로 끝난다. 각 pull은 model 게이트를 거치고, 대기하는 동안에는 model permit을 잡지 않는다. 대기 workflow는 Goal 실행처럼 workflow 게이트를 거쳐 admission한다.
- (2026-10-27 대체) 재시도 범위는 owner의 모델 스트림 pull이 아니라 새 loop에서 Goal run의 모델이다(`model/unsent-retry.ts`). part가 하나도 오지 않은 `RequestNotSent`만 다시 보내고, 대기·소진·취소 규칙은 그대로다. "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)".
- 구현: Goal run 하나가 attempt 하나다. 상위 Goal run은 `agent_run_attempts`를 만들지 않으므로 키는 bound run ID와 그 run의 대기 순번이다. 순번은 프로세스 카운터가 아니라 그 run에 저장된 대기 workflow 수에서 정한다. 백오프와 한도는 한 provider 요청의 연속 재시도 횟수와 첫 실패 시각으로 센다. `retryAt`은 admission 전에 owner가 한 번 계산해 workflow payload(SQLite)에 저장한다. workflow 본문은 저장된 값으로 `DurableClock`만 다시 건다.
- 구현: 소진되면 `external_dependency` blocker를 기록한다. run이 실패로 끝나도 blocker가 남는다. 취소·일시 중지·중단·phase 변경은 대기 workflow를 interrupt하고 timer를 지운다. 대기 중인 시각은 workflow 패널에 표시한다.
- 소진 한도(2026-10-13 확정): 한 provider 요청의 첫 실패부터 다음 재시도 시각까지 24시간. 횟수 한도는 두지 않는다. 대기 상한이 30분이라 횟수 한도는 경과 시간 한도보다 먼저 끝나 긴 장애를 버티지 못한다. 재시도는 같은 요청을 다시 보낼 뿐 새 작업이나 단계를 만들지 않으므로 순환·무한 작업 감지는 이 경계에 두지 않는다. Plan 의존 순환은 `PlanDependenciesRejected`가 막는다.
  - (2026-12-04 대체, 계획 058) 24시간 한도와 같은 run 안의 재시도를 없앴다. 바깥 원인으로 끊긴 run을 새 run으로 다시 돌리고, 다시 돌린 run이 단계를 하나도 저장하지 못하면 멈춘다("끊긴 실행은 사람에게 묻지 않고 이어 간다").
- 예외(2026-10-13): 서버 종료로 끊긴 Goal run 중 다음 run이 모르고 반복할 일이 없는 run(`endedWithKnownEffectsSql`)은 재시작 후 자동으로 이어간다. 판정은 다음 run의 입장 fence(승인된 Plan의 서버 자동 진행 2026-10-02의 2026-10-13 수정)와 같은 규칙이다. 도구를 실행하지 않았거나, 실행한 도구가 모두 `succeeded`이고 읽기 전용이 아닌 도구마다 `tool_result`가 세션 기록에 있는 run이다. 그 run에 대기 중이던 재시도가 있으면 저장된 `retryAt`에, 없으면 바로 이어간다. 이는 "요청 후 실패는 재시도하지 않는다"에 대한 명시적 예외다. 근거: owner 도구 호출은 실행 전에 장부에 예약되므로, 장부에 없는 도구는 실행되지 않았다. 기록된 도구 결과는 새 run이 transcript에서 읽으므로 같은 변경을 모르고 반복하지 않는다. 끊긴 run은 재생하지 않는다. 새 continuation run이 Plan과 transcript를 기준으로 남은 단계를 이어간다(Work Trace 2026-09-20). 자동 진행 상태는 `retrying`으로 저장하고, 대기 workflow가 다시 재시작돼도 복원된다. 사용자 취소·일시 중지는 이 이어가기도 멈춘다.
- 예외의 범위 밖: `pending`·`uncertain` 도구, 결과 기록이 없는 쓰기 도구, 이름 없는 작업이 남은 run은 fence를 유지한다. 자동으로 이어가지 않고 `server_restarted` blocker로 이유를 표시한다. 이 blocker는 서버만 기록한다.

### 구독 provider 스트림 실패의 전송 단계 분류 (2026-10-13)

- `SubscriptionStreamFailed.reason`의 `TransportUnavailable`을 다음 넷으로 나눈다. 다른 reason(`ProviderRejected`, `InvalidToolCall` 등)과 로그의 `code: failure._tag`는 그대로다. 이 reason은 영속화하지 않는다.
  - `RequestNotSent { stage: "dns" | "connect" | "tls" }`: 요청 본문이 provider에 도달하지 않았음이 확정된 실패. fetch가 거절한 오류의 `cause.code`가 `ENOTFOUND`·`EAI_AGAIN`(dns), `ECONNREFUSED`·`ENETUNREACH`·`EHOSTUNREACH`·`UND_ERR_CONNECT_TIMEOUT`(connect), 인증서 검증 오류(tls)일 때만 해당한다.
  - `ProviderStatusRejected { statusClass: "client_error" | "server_error" }`: provider가 HTTP 오류 상태로 거절. 상태 범주만 남기고 응답 본문·메시지는 경계 밖으로 내보내지 않는다. Anthropic prompt-cache 거절은 기존대로 `ProviderFeatureRejectedError`로 baseline 요청을 한 번 다시 보낸다.
  - `ResponseInterrupted`: 응답 헤더를 받은 뒤 본문 스트림이 끊기거나, 이벤트를 하나라도 받은 뒤 실패. (2026-11-09) 끊긴 본문 읽기의 transport 코드를 `codes`로 담는다("구독 응답이 도중에 끊기면 transport 코드를 남긴다 (2026-11-09)").
  - `RequestOutcomeUnknown`: 그 외 모든 실패. `ETIMEDOUT`·`ECONNRESET`·`UND_ERR_SOCKET`·헤더 timeout·redirect 거절·코드 없는 오류는 요청이 전송됐을 수 있으므로 여기에 둔다. 요청이 전송된 것으로 취급한다.
- 분류는 입출력 경계에서 구조화된 값으로만 한다. OAuth 클라이언트가 fetch 단계(오류 code)·HTTP status·본문 스트림 단계를 `oauth/protocol.ts`의 `ProviderStreamFailed`로 표현하고, 어댑터는 첫 이벤트 수신 여부만 더해 `SubscriptionStreamFailed`로 옮긴다. `Error.message` 키워드로 분류하지 않는다.
- 자격 증명 읽기·토큰 갱신 실패처럼 OAuth 클라이언트가 `ProviderStreamFailed`로 표현하지 않는 오류는 `RequestOutcomeUnknown`으로 보수적으로 둔다.
- 모델 스트림의 HTTP 거절은 더 이상 `OAuthHarnessError`에 provider 오류 문구를 담지 않는다. live 검증 스크립트도 상태 범주만 본다.
- 이 단계는 재시도를 추가하지 않는다.
- 수정(2026-10-30): provider가 거절한 이유를 사용자와 로그까지 전한다. 상태 범주만으로는 원인을 알 수 없었다. 예를 들어 assistant로 끝난 요청을 Anthropic이 400으로 거절해도 `client_error`만 남았다. Claude Code(`API Error: …`), jcode, pi는 provider 문구를 그대로 보여 준다.
  - `ProviderStatusRejected`에 HTTP `status`, 오류 envelope의 `error { type, message }`, `requestId`를 담는다. `requestId`는 `request-id` 헤더 값이고, 헤더가 없으면 body의 `request_id`를 쓴다. envelope이 아닌 body면 `error`는 null이다. 원문 body는 경계 밖으로 내보내지 않는다.
  - 스트림 중 `error` 이벤트(`ProviderRejected`)도 provider의 `type`·`message`를 담는다.
  - provider message는 Claude Code처럼 1000자로 자른다. 토큰은 `Authorization` 헤더로만 가고 envelope에 되풀이되지 않는다.
  - `SubscriptionStreamFailed.message`는 이 값으로 만든다(`Anthropic API error 400: invalid_request_error: … (request req_…)`). 사용자에게 보이는 실패 문구, run 실패 기록, `subscription model request failed` 로그의 `detail`이 이 문구다.

### Goal full-loop transport: Effect Worker/RPC protocol boundary (2026-10-10)

- (2026-10-27 대체) Goal worker와 이 전송을 지웠다. "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)".

- The production full-loop uses `@effect/platform-node` `NodeWorker`, `effect/workers` `Worker`/`SerializedWorker`, and `effect/rpc` `Rpc`/`RpcGroup`/`RpcMiddleware`. The old handwritten worker frame parser, pending-Promise resolver, and chunk-ack listener are no longer on this production path.
- `RunFullLoop` is a schema-decoded streaming RPC. Its capability middleware compares the complete session/run/Goal/revision/generation/token tuple before the SDK loop runs. Transferable `MessagePort` schema carries a dedicated reverse owner-RPC channel; the reverse server still executes the existing owner ledger/admission checks, so RPC transport does not become a second authority or source of truth.
- The MessagePort protocol adapter is project-owned and scoped: bounded inbound queue, typed close/message/overflow failures, structured-clone codec, transfer-list support, native RPC acknowledgements, and listener/port cleanup. `streamBufferSize: 0` keeps producer progress tied to consumer acknowledgement rather than adding an unbounded application buffer.
- Worker and reverse-port protocol Layers live for the execution Scope, SDK interruption aborts its `AbortController`, and Scope finalization awaits actual worker termination before releasing owner asset hooks. A dispatched owner operation is never retried by the transport; the existing durable operation ledger reuses only succeeded receipts and stops pending/uncertain effects.
- Goal worker pins copy the build-produced self-contained `.mjs`; its SHA-256 verifies bytes and a Goal/build hash identifies the source generation. They no longer capture protocol source files or SDK dependency trees on first request.

### Owner RPC fingerprint의 bounded evidence와 해시 비교 (2026-10-11)

- (2026-10-27 대체) owner RPC를 지워 fingerprint를 비교하는 곳(권한·high-water·cached reply·uncertain fence)이 없다. 새 도구 장부는 같은 형식으로 도구 호출만 적는다. 큰 middleware의 index/hook 보관은 새 행에 없고, 구형 fingerprint의 offline 변환은 남는다. "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)".

- 반복 context snapshot을 fingerprint에 저장하지 않고, 기존 canonical request 전체의 SHA-256과 명시적 버전 envelope로 비교한다. 진단·읽기 복구 입력은 16,384자까지, 큰 middleware는 index/hook만 보관한다. 권한·high-water·cached reply·uncertain fence는 유지한다.
- 구형 fingerprint도 동일 digest로 비교하며 명시적 offline 변환만 지원한다. 불변 읽기 복구 receipt에 연결된 원래 fingerprint를 변경하지 않는다. 실제 변환과 공간 회수는 검증된 복구 백업과 전후 비-fingerprint 데이터 일치 확인을 전제로 한다.
- 마이그레이션 백업은 검증·재기동·수용 이후 정리 가능한 일시 복구 자료다. 전체 원본의 영구 보관을 제품 요구사항으로 추가하지 않는다. 현재 완료 snapshot과 모델 context 압축은 참조 대상 원본을 대체하는 완전한 보관본이 아니므로 snapshot 완료만으로 ledger/실패/증거를 자동 삭제하지 않는다. 장기 정리는 독립 복원 검증과 run retirement/tombstone 및 최소 idempotency 증명 정책을 별도로 설계한다.
- 상세 근거: [owner-rpc-fingerprint-remediation-2026-10-11.md](owner-rpc-fingerprint-remediation-2026-10-11.md).

### 칸반 카드 배정에 DurableQueue 채택 (2026-10-18)

- "Durable approval, timer, and queue boundary (2026-10-10)"의 DurableQueue 보류를 칸반 카드 배정에 한해 푼다. 카드 실행 하나가 큐 item 하나다.
- 재전달은 replay가 아니라 이어가기다. 재전달된 카드는 같은 카드 worktree와 이전 transcript를 보고 새 attempt로 남은 일을 한다. 근거는 "Provider 요청 전 transport 실패의 durable 재시도 경계 (2026-10-13)"의 이어가기 예외와 같다.
- 이어가기 fence는 그대로다. `pending`·`uncertain` 도구나 결과 기록이 없는 쓰기 도구가 남은 attempt는 자동으로 이어가지 않고 `human_decision`으로 보낸다. worktree 밖 부작용은 owner ledger receipt로만 판정한다.
- 멱등 키는 `goalId:cardId:attemptNo`이고 attemptNo는 owner가 저장된 값에서 정한다. 시도를 다 쓴 item은 카드를 `blocked`로 표시하고, 보드에서 다시 큐에 넣는 경로를 함께 둔다. 이 경로 없이는 활성화하지 않는다.
- 큐 저장소는 owner Database 연결을 쓰는 프로젝트 소유 `PersistedQueue` store다. 별도 DB를 두지 않는다.
- 동시에 실행하는 카드 수는 기기 사양에 따라 다르므로 사용자 설정으로 둔다.
- 보드·큐 멱등 키·브랜치는 `goalInstanceId` 기준이다. Goal 수정은 instance를 유지하고 버전만 올리므로 key를 다시 매기지 않는다. 카드 attempt는 배정 시 Goal·Plan 버전을 고정하고, 최신 값과는 배정·verify·merge 경계에서만 비교한다. 새 Goal 전환으로 pointer가 바뀐 뒤 재전달된 이전 instance item은 실행하지 않고 `Superseded`로 완료한다.
- 칸반 모드에서 같은 instance의 Goal을 수정하면 일괄 정지하지 않는다. 시작 전 카드 배정만 잠시 멈추고, 오케스트레이터가 카드마다 `Continue`·`Amend`·`Stop`·`Replace`·`NeedsDecision` 중 하나로 판정해 바로 적용한다. 사용자는 어떤 판정이든 보드에서 뒤집을 수 있다. 카드 브랜치에 작업을 남기므로 `Stop`·`Replace`도 되돌릴 수 있다(2026-10-29 정정: 코드는 이 카드를 `Cancelled`로 정리해 스냅샷 커밋 뒤 폴더를 지운다). 이 규칙은 칸반 모드에서 "실행 중 명시적 Goal 변경 동기화 (2026-10-06)"의 즉시 Plan 복귀를 대신한다.
- 통합 검증을 통과한 Goal 브랜치는 Goal을 시작한 사용자 브랜치에 자동으로 merge한다. 대상이 보호 브랜치(프로젝트 설정, 기본 `main`·`staging`)면 자동 merge하지 않고 사용자가 PR이나 수동 merge를 고른다. 같은 대상으로 가는 merge는 대상 브랜치별로 하나씩 처리하고, 충돌은 사용자 판단으로 넘긴다. 대상 브랜치가 checkout된 작업 트리에 커밋하지 않은 변경이 있으면 merge하지 않고 기다린다.
- 카드는 Goal 브랜치에 카드당 squash commit 하나로 통합한다. 저장소의 실제 브랜치 전략과 같다.
- 카드 worktree는 `~/.context-generactive-agent-worktrees/<goalInstanceId>/<cardId>`에 둔다. storage root는 credential directory라 그 아래에 두지 않고, 보호 경계에 예외를 만들지 않는다. 카드 서브에이전트의 도구 루트는 그 worktree다.
- 기본값: 동시 실행 수는 CPU 코어 수의 절반(최소 1, 최대 4), 카드당 최대 시도 수는 3이다. provider 장애 재시도는 시도 수와 따로 센다.
- 여러 Goal을 끝까지 자동으로 돌리려면 Goal 사이 조정이 필요하므로, 프로젝트 스케줄러(LLM 아닌 결정적 서비스)를 첫 범위에 넣는다. round-robin offer, Goal 간 `dependsOn`, 대상 브랜치별 merge queue, upstream 변경 신호, 파일 겹침 알림, 통합 `human_decision` inbox를 맡는다.
- 설계: [kanban-orchestration.md](kanban-orchestration.md).
- 슬라이스 A 세부 결정 (2026-10-18):
  - 카드 상태는 새 저장부터 `CardStatus`로 쓴다. 이전에 저장된 `pending`·`completed`는 읽을 때만 해석하고(의존이 끝났으면 `ready`, 아니면 `backlog`), 저장된 행을 다시 쓰지 않는다.
  - 모델 도구 계약(`update_workflow_progress`의 `pending`·`in_progress`·`completed`·`blocked`)과 실행 프롬프트의 단계 표기는 바꾸지 않는다. 카드 상태는 그 어휘로 매핑한다(`backlog`·`ready`→pending, `verify`→in_progress, `human_decision`→blocked, `done`→completed). Goal 실행 스케줄은 `backlog`와 `ready`를 모두 시작 전으로 보고 의존 충족으로 시작 여부를 정한다.
  - 카드 계약의 Evidence 필드 이름은 `requiredEvidence`다. 이미 있는 `evidence`(실제로 기록된 근거)와 구분한다. Risk는 `low`·`medium`·`high`다. `update_plan`으로 같은 step id를 다시 계획하면 계약 필드를 유지한다.
  - 작성자: 사용자 보드 API는 `User`, Goal 실행 run의 `update_plan`·`update_workflow_progress`는 `Orchestrator(runId)`로 남긴다. phase·Goal·lifecycle 저장과 이전 revision은 작성자를 추측하지 않고 NULL로 둔다.
  - 사용자 보드 변경은 본 Plan의 `planVersion`을 함께 보낸다. 그사이 Plan이 바뀌었으면 `plan_version_conflict`로 거절한다. 적용된 변경은 `plan.version`을 올린다.
  - 카드 취소는 Plan에서 카드를 뺀다. 다른 카드가 그 카드에 의존하면 `PlanDependenciesRejected`로 거절한다. `done` 카드의 수정·취소는 `card_finished`로 거절한다. 순서 변경은 실행 중 카드에도 바로 적용한다.
  - 사용자가 `in_progress` 카드를 수정·취소하면 `board_change_requests`에 `pending`으로만 저장한다. 수정 요청도 저장 전에 의존 규칙을 검사한다. 오케스트레이터 작성자의 변경은 바로 적용한다.
  - 사용자가 추가한 카드의 상태는 의존 충족 여부로 `backlog`·`ready` 중 하나가 된다. 이 슬라이스에서 사용자는 카드 상태를 직접 바꾸지 않는다.

### 칸반 카드 실행기와 큐 저장소 구현 경계 (2026-10-18)

- Goal 브랜치는 사용자 HEAD에서 ref만 만든다(`git branch`). 카드 worktree는 `CardWorktrees.lease`(acquireRelease)로 attempt 동안 잡고, lease 중에는 정리하지 않는다.
- 정리 규칙: `Done`은 worktree와 카드 브랜치를 지운다(깨끗한 worktree만). 취소(`Cancelled`)는 남은 변경을 카드 브랜치에 스냅샷 커밋한 뒤 worktree만 지우고 브랜치는 남긴다. `Blocked`·`HumanDecision`은 그대로 둔다.
- squash 통합은 Goal별로 직렬화하고, 사용자 작업 트리 없이 `commit-tree` + `update-ref <new> <old>`(CAS)로 Goal 브랜치를 옮긴다. 커밋 메시지에 `Ctx-Card: <goal>/<card>` trailer를 남겨 같은 카드의 재통합을 `AlreadyIntegrated`로 판정한다. Goal이 앞서 있으면 `GoalAdvanced`로 멈추고, 호출자가 `syncWithGoal`(merge) 후 다시 verify한다. merge 충돌은 abort하고 파일 목록과 함께 실패한다.
- 내부 카드 브랜치 커밋은 `--no-verify`로 hook을 건너뛴다. 저장소 hook은 Goal이 사용자 브랜치에 들어갈 때 적용된다. 사용자 git identity와 설정은 그대로 쓴다.
- ref를 바꾸는 git 호출은 uninterruptible로 끝까지 실행해 결과를 항상 관찰한다. 실패한 git 호출은 자동으로 다시 하지 않는다.
- git이 없거나, git 저장소가 아니거나, 커밋이 없으면 `SequentialRequired`로 알리고 카드를 순차로 실행한다.
- 카드 도구 루트: `cardToolProject`가 project root를 카드 worktree(저장소 안 프로젝트 하위 경로 포함)로 바꾸고, outside 도구에 fence(사용자 작업 트리, 프로젝트 root, worktree base)를 붙인다. fence는 대상이 그 아래이거나 위(상위 폴더 listing)여도 `outside_tool_root`로 거부한다. credential·storage root 규칙은 바꾸지 않는다.
- PersistedQueue store는 owner 연결 위 `effect/sql` 어댑터로 `persisted_queue_items`에 저장하고, 시각은 Effect `Clock` 밀리초다. owner 프로세스만 store를 만든다. 시작할 때 이전 owner가 잡은 행을 풀어 재전달한다(시도 수는 유지). 실패 기록(`last_failure`)에는 오류 태그만 남기고 provider 본문은 남기지 않는다. requeue는 failed 행만 attempts 0으로 되돌리고 id(멱등 키)는 유지한다. `PersistedQueue.layerCleanup`은 같은 store로 `memoryAgentLayer`에서 돈다.
- 동시 실행 수 사용자 값은 1~32이고, 비우면 기본값(CPU 코어 절반, 1~4)을 쓴다.

### 칸반 human_decision 대기와 통합 inbox (2026-10-18)

- 카드 상태 이동은 `Workflows.transitionCard(sessionId, { cardId, from, to }, author)` 하나로 한다. 허용 전이 표(`cardTransitions`)를 두고, `done`은 끝 상태다. 카드가 `from`에서 이미 바뀌었으면 `card_status_changed`로 거절해 두 작성자가 같은 카드를 동시에 옮기지 못한다. `backlog`·`ready`로 옮기면 의존 충족 여부로 둘 중 하나가 되고, 이동 뒤 시작 전 카드 전체를 다시 계산한다. 상태 이동은 진행이므로 `plan.version`을 올리지 않는다(사용자 보드 편집의 버전 충돌을 만들지 않는다).
- `HumanDecisions.request`가 카드를 `human_decision`으로 옮기고 대기를 시작한다. 카드가 먼저 움직이므로 오케스트레이터가 아직 실행하는 카드에 대기가 생기지 않는다. 요청 ID는 `(sessionId, goalInstanceId, cardId, key)`에서 나온 workflow execution ID다. 같은 key의 재요청은 상태와 관계없이 기존 요청을 돌려주고 카드를 다시 옮기지 않는다.
- 요청 종류와 선택지, 응답 후 카드 상태: `UncertainSideEffect`(continue·retry→ready, stop→blocked), `IntegrationConflict`(resolved→verify, rework→ready, stop→blocked), `ImpactUnclear`(continue→ready, replace·stop→blocked), `RetryExhausted`(requeue→ready, stop→blocked), `ProtectedBranchMerge`(create_pr→ready, manual_merge→done; 슬라이스 F에서 Goal 단위 판단으로 바뀌어 카드를 옮기지 않음). 오케스트레이터는 보드를 다시 읽고 `forCard`/`get`으로 답을 읽어 다음 일을 정한다. 요청에는 자유 텍스트를 두지 않고 도구 이름·파일·버전·브랜치 같은 메타데이터만 둔다.
- 답에 따른 카드 이동은 workflow 안의 Activity로 `User` 작성자가 한다. 답이 저장된 뒤 재시작해도 Activity가 이어서 실행된다. 그사이 카드가 `human_decision`을 떠났거나 Goal이 바뀌었으면 답은 남기고 카드는 옮기지 않는다.
- 다른 두 답이 동시에 오면 저장된 답이 이긴다. 진 쪽은 저장된 값을 다시 읽어 `answer_conflict`로 거절한다.
- 닫기는 사유(`orchestrator_cancelled`·`goal_replaced`·`card_stopped`)를 `human_decision_closures`에 먼저 쓰고 workflow를 interrupt한다. 시작할 때 사유 행이 있는데 아직 대기 중인 workflow는 interrupt를 마저 하고, Goal pointer가 바뀐 세션의 대기는 `goal_replaced`로 닫는다. Goal 교체를 직접 알리는 hook은 두지 않았다. 응답 시 pointer가 다르면 그 요청을 닫고 `goal_superseded`로 거절하며, 보드·inbox 조회는 현재 Goal의 요청만 보여 준다. pointer를 바꾸는 쪽(C·F)은 `closeSuperseded(sessionId)`를 부를 수 있다.
- 사용자가 보드에서 `human_decision` 카드를 취소하면 그 카드의 대기를 `card_stopped`로 닫는다. 닫힌 요청에 대한 답은 `request_closed`로 거절한다. 닫기는 답이 아니다.
- 통합 inbox는 사이드바의 "판단 대기"다. 프로젝트의 모든 세션에서 현재 Goal의 미응답 요청을 오래된 순으로 보여 주고, 거기서 바로 답하거나 `card` 쿼리로 그 대화의 보드를 열어 카드를 표시한다. 응답은 대상 세션의 lease를 확인한다(다른 창이 쓰는 세션이면 423). 요청·응답·닫기는 `run-state` 세션 이벤트를 보내 보드와 inbox를 다시 읽게 한다.
- (2026-12-04, 계획 055) "끊긴 실행은 사람에게 묻지 않고 이어 간다"로 `UncertainSideEffect`가 없어졌다.

### 칸반 오케스트레이터 루프와 카드 큐 (2026-10-18)

- 셸 샌드박스 안의 git은 주 저장소의 `.git/worktrees/*/index.lock`과 ref를 쓰지 못한다(`Operation not permitted`, 실측). 그래서 worktree 생성, 카드 커밋, squash·sync는 owner가 한다. 카드 에이전트에게는 커밋하지 말라고 지시하고, owner가 attempt가 끝난 뒤 `commitWork`로 카드 브랜치에 커밋한다.
- 동시 실행 수는 큐 worker 수가 아니라 `take` 앞의 Semaphore로 제한한다. worker는 상한(32)만큼 띄우고, 설정이 바뀌면 `CardQueueGate.reconfigure`가 permit 수를 바로 바꾼다. 실행 중인 카드는 끊지 않는다. 동시 실행 수를 저장하는 경로는 저장 뒤 `reconfigure`를 불러야 한다.
- DurableQueue는 handler 실패를 item 완료로 처리하므로, 전달 한도 3은 owner가 실행 도중 죽어 같은 item이 다시 전달되는 경우에만 쓰인다. 카드 실패(에이전트 실패, 검증 실패, 통합 실패)는 오케스트레이터의 실패 사다리로 다룬다: 첫 실패는 바로 다시, 두 번째는 backoff 뒤 다시, 세 번째는 replan 요청과 함께 `blocked`, replan 뒤 다시 세 번 실패하면 `human_decision`.
- 한도를 다 쓴 item은 dead-letter가 되고, 루프가 카드를 `blocked`(사유 `DeadLettered`)로 옮긴다. 보드의 "다시 대기열에"는 같은 item을 attempts 0으로 되살리고 attempt 기록을 다시 연다. 새 attempt 번호를 만들지 않으므로 이어가기다. requeue와 루프의 한 번 보기는 같은 Semaphore로 순서를 지킨다.
- attempt 결과는 handler가 `kanban_card_attempts`에 먼저 기록하고(첫 기록만 유효), 오케스트레이터는 workflow를 기다리지 않고 기록을 읽어 처리한다. 재시작한 owner는 저장된 보드와 기록에서 이어가고, 아무것도 replay하지 않는다.
- 카드 run은 `kanban_card_runs`에 남고, fence는 결과가 불확실한 run이 있으면 에이전트를 부르지 않고 `Fenced`로 끝낸다. 사람이 판단한 뒤 이어가게 하려면 `acknowledged_at`을 채운다(슬라이스 D의 몫).
- 통합: verify 통과 → squash. Goal 브랜치가 앞서 있으면 sync 후 같은 카드를 다시 verify한다(최대 3회). sync 충돌이면 그 카드를 해결 카드로 대체한다. 해결 카드는 원래 카드 브랜치를 읽기 전용으로 참고해 현재 Goal 브랜치에 같은 변경을 다시 적용한다. 해결 카드가 다시 충돌하면 `human_decision`이다.
- `dependsOn`은 필수 순서, `boundaries` 겹침은 힌트다. 실행 중이거나 verify 중인 카드와 경계가 겹치는 카드는 그 카드가 끝날 때까지 배정을 미룬다. `human_decision`·`blocked` 카드는 슬롯을 쓰지 않는다.
- 사용자 변경 요청: `Apply`는 카드를 바꾸고 실행 중이면 멈춘 뒤 같은 대화에서 변경 메모와 함께 이어가게 한다. `Reassign`은 같고 새 대화(generation+1)에서 시작한다. 취소 요청은 `Apply`만 받는다. `Reject`는 이유와 함께 `rejected`로 남긴다.
- Goal 버전이 올라가면 루프가 hold를 걸어 새 배정과, 이전 Goal로 끝난 카드의 결과 처리를 멈춘다. 모델이 `apply_goal_change`로 카드마다 판정을 적용하면 hold를 풀고 Goal 버전을 따라간다.
- 칸반 보드인 Goal은 `updateGoal`이 Plan 단계로 돌아가지 않는다(execute·verify 유지). 칸반이 아닌 Goal의 동작은 그대로다.
- 칸반 세션의 채팅 모델은 카드를 직접 실행하지 않는다. 자동 이어가기(workflow follow-up)를 하지 않고, 루프가 replan·변경 요청·Goal 변경·전체 완료를 알릴 때만 kanban follow-up으로 깨운다. 같은 상황은 한 번만 알린다. 보드 도구는 부모 run에만 주고 카드 에이전트에게는 주지 않는다.
- 카드 에이전트와 검증자는 카드·세대별 이름을 가진 세션 서브에이전트로 돈다(`Subagents.runAttempt`). 부모 run 없이 시작하고, 시작 전에 chat run id를 등록한 뒤에만 도구를 부를 수 있다. 검증자는 읽기 도구와 `run_skill`만 받고 `record_card_verdict`로 판정을 남긴다.

### 칸반 오케스트레이터와 human_decision 연결 (2026-10-18)

- 오케스트레이터는 카드를 `transitionCard`로 `human_decision`에 직접 옮기지 않는다. 모든 경로가 `HumanDecisions.request`를 부르고, request가 카드를 옮긴다. 경로와 요청 종류: 재계획 뒤 반복 실패는 `RetryExhausted`(시도 수 = 마지막 attempt 번호), 해결 카드의 재충돌은 `IntegrationConflict`(충돌 파일), 결과가 불확실한 run fence는 `UncertainSideEffect`, `apply_goal_change`의 `NeedsDecision`은 `ImpactUnclear`(Goal 버전 쌍)다. 실행 중 카드는 request로 옮긴 뒤 attempt를 멈춘다.
- `UncertainSideEffect`에 fence를 건 `runId`를 넣는다. 사람의 답이 그 run의 fence를 푸는 근거다. run 기록에서 도구 이름을 알 수 없으면 `toolNames`는 빈 배열이고, 화면은 일반 문구를 보여 준다.
- 요청 key는 occasion마다 정한다: `retry_exhausted:<attemptNo>`, `uncertain_side_effect:<runId>:<attemptNo>`, `integration_conflict:<attemptNo>:<이 카드의 답한 충돌 요청 수>`, `impact_unclear:<from>:<to>`. 같은 결과를 다시 처리해도(예: 처리 표시 전 crash) 같은 요청을 돌려받아 두 번 묻지 않는다. 답한 뒤 다시 생긴 상황은 새 attempt나 답 수 때문에 새 key가 된다. 루프가 본 상태에서 카드가 이미 다른 곳으로 옮겨졌으면 묻지 않는다.
- 답에 따른 카드 이동은 D가 한다. 루프는 매 look에서 보드를 읽은 뒤, 배정 전에 아직 따르지 않은 답을 한 번씩 따른다(`kanban_decision_followups`). 답은 카드를 옮기기 전에 저장되므로, 루프가 ready로 본 카드의 답은 이미 읽힌다. 따르는 일: `requeue`는 실패 streak·backoff·사유를 지운다. `continue`·`retry`는 해당 run을 acknowledge하고 다음 attempt에 메모를 남긴다(`retry`는 사람이 반영 안 됨을 확인한 경우라 자동 재실행이 아니다). 충돌 `resolved`는 사유만 지우고 verify 카드를 다시 검증·통합하며, `rework`는 메모를 남긴다. `ImpactUnclear`의 `replace`는 카드를 replan 요청으로 표시해 모델이 대체하게 한다. `stop`은 카드를 `blocked`에 둔다.
- 답하는 API는 답 뒤에 그 Goal의 루프를 poke한다. 다른 경로는 다음 poll에서 이어진다.
- 닫기: 모델의 `Stop`·`Replace` 판정, 카드 취소(직접 취소, 변경 요청 취소), split·merge로 빠지는 카드는 `card_stopped`로 닫는다. 모델이 `human_decision` 카드를 다른 상태로 옮기면 사람 대신 정한 것이므로 `orchestrator_cancelled`로 닫는다. 새 Goal이 적용되면(`settleNewGoalRequest`가 `applied`) 채팅 쪽에서, 그리고 루프가 pointer 변경을 발견해 멈출 때 `closeSuperseded(sessionId)`를 부른다. 닫기는 답이 아니므로 카드를 옮기지 않는다.
- 동시 실행 수: `KanbanSettings`가 저장한 값을 구독자에게 알리고, `CardQueueGate`가 layer를 만들 때 구독해 바로 permit 수를 바꾼다. 설정을 저장하는 어떤 경로도 따로 `reconfigure`를 부를 필요가 없다. 설정 화면·API는 슬라이스 F에서 추가했다(아래 프로젝트 스케줄러 항목).

### 칸반 프로젝트 스케줄러 (2026-10-18)

- 공정성: 동시 실행 슬롯은 같은 기기의 모든 활성 Goal이 함께 쓴다. Goal 우선순위(high·normal·low)는 가중치 4·2·1이다. 슬롯은 가중치에 비례한 몫으로 나누고, 몫이 같으면 가장 오래전에 슬롯을 받은 Goal부터 돌아가며(round-robin) 준다. 아직 수요를 알리지 않은 활성 Goal은 상한만큼 원한다고 본다. 그래서 먼저 깨어난 Goal이 슬롯을 독차지하지 않는다. 쓰지 않는 몫은 원하는 다른 Goal이 쓴다.
- Goal 간 `dependsOn`: 같은 프로젝트의 Goal만 지정할 수 있다. 자기 자신, 다른 프로젝트, 순환은 `GoalScheduleRefused`(reason `self_dependency`·`other_project`·`dependency_cycle`)로 거절한다. 선행 Goal의 merge 상태가 `Merged` 또는 `ManualMerge`가 되면 풀린다. 기다리는 Goal은 새 카드를 시작하지 않고 슬롯을 쓰지 않으며, 선행 Goal이 풀리면 스케줄러가 루프를 깨운다. 의존은 보드에서 켜고 끈다.
- Goal 대상 브랜치: kanban을 시작할 때 사용자 checkout의 현재 브랜치를 대상으로 저장한다(`kanban_goal_schedules`). 브랜치가 없으면(detached) `Stopped(no_target)`로 자동 merge하지 않는다.
- Merge queue(`GoalMerges`): 카드가 모두 done이면 오케스트레이터가 `offer`한다. 대상 브랜치마다 하나씩 직렬로 처리한다.
  - 대상이 Goal 브랜치보다 앞서 있으면 `merge-tree`로 대상을 Goal 브랜치에 먼저 합치고(`commit-tree` + `update-ref` CAS), 다시 검증한다.
  - 검증은 Goal head마다 한 번이다. Goal 단위 검증자(`GoalVerifier`, 에이전트 `goal-verify`)가 분리된 `.goal` worktree에서 돈다. 통과한 head는 `verified_head`에 남겨 같은 head를 다시 검증하지 않는다. 실패는 `goal_unverified` attention이다.
  - 대상 전진: 사용자 checkout이 대상 브랜치에 있으면 그 안에서 `merge --ff-only`, 아니면 `update-ref` CAS다. 사용자 checkout에 추적 파일의 미커밋 변경이 있으면 `WaitingWorktree`로 기다리고 덮어쓰지 않는다. 추적되지 않는 파일은 막지 않는다.
  - 대상과 충돌하면 `MergeConflict`(충돌 파일, 선택지 resolved·stop)를 묻는다. key는 `merge_conflict:<goalHead>:<targetHead>`다.
  - 보호 브랜치(프로젝트 설정, 기본 `main`·`staging`)는 `ProtectedBranchMerge`를 묻는다. key는 `protected_branch:<goalHead>`다. `create_pr`는 `gh`가 PATH에 있을 때만 선택지로 주고, 고르지 않으면 push하지 않는다. `manual_merge`는 사용자가 직접 merge한 것으로 보고 의존을 푼다.
  - PR 생성은 push 뒤 `gh pr create`다. 시작 전에 `PullRequestPending`을 기록한다. owner가 다시 시작할 때 이 상태가 남아 있으면 `PullRequestUncertain`으로 바꾸고 다시 실행하지 않는다.
- Goal 단위 판단: 카드가 아니라 Goal에 대한 판단은 cardId `@goal`로 기록하고 카드를 옮기지 않는다. 그래서 슬라이스 D의 `ProtectedBranchMerge` 응답 매핑(create_pr→ready, manual_merge→done)은 카드 이동 없음으로 바꿨다.
- Upstream 반영: Goal이 merge되면 같은 대상 브랜치의 진행 중인 다른 Goal에 `upstream_pending`을 표시한다. 그 Goal의 루프가 대상을 Goal 브랜치에 합치고, 바뀐 파일과 `boundaries`가 겹치는 done 카드만 다시 검증한다. `boundaries`가 없는 done 카드는 영향받은 것으로 본다. 다시 검증에 실패하면 `upstream_regressed` attention이다. 합치기가 충돌하면 지금 묻지 않고 그 Goal의 merge 때 `MergeConflict`로 다룬다.
- 파일 겹침: 카드를 배정하기 전에 `boundaries`를 다른 Goal의 카드와 비교한다. 다른 Goal에서 실행·검증 중인 카드와 겹치면 그 카드가 먼저다. 이 카드는 미루고, 두 보드에 알림을 남긴다. 아직 merge되지 않은 다른 Goal의 done 카드와 겹치면 순서를 정할 수 없으므로 `FileOverlap`(선택지 wait·proceed, 둘 다 카드를 ready로)을 묻는다. key는 `file_overlap:<otherGoal>`다.
- 모든 카드가 끝났을 때의 채팅 알림은 "merge queue에 넘겼다"는 내용으로 바꿨다. 모델이 직접 merge하지 않는다.
- `closeSuperseded`: 새 Goal 요청 승인 경로와 루프가 pointer 변경을 발견하는 경로에서 부른다. Goal pointer가 새 instance로 바뀌는 모든 경로에서 이전 Goal의 대기 판단을 닫는다. 채팅 도구의 직접 `startNewGoal` 경로는 2026-11-03에 지웠다. 도구는 요청(`requestNewGoal`)만 남기고, owner가 실행이 끝난 뒤 적용한다.
- 설정: `GET/POST /api/settings/kanban`(동시 실행 수 1~32, null이면 기기 기본값), `GET/POST /api/projects/:project/kanban`(보호 브랜치 목록, 빈 목록이면 모든 브랜치에 자동 merge). 우선순위·의존은 세션 칸반 API의 `SetPriority`·`SetDependencies` 액션이다. 설정 화면은 "실행 › 칸반 실행", 보드는 Goal 스케줄 패널에서 바꾼다.
- 칸반이 아닌 Goal은 스케줄러·merge queue에 등록하지 않으므로 동작이 그대로다.

### 칸반 전체 흐름 검증에서 정한 것 (2026-10-18)

- verify 판정은 판정을 시작할 때의 카드에 대한 것이다. 판정이 끝났을 때 카드가 verify를 떠났거나(Amend·변경 요청 Apply) Goal 변경 hold가 걸렸으면 통합하지 않는다. 카드는 다시 실행되거나 hold가 풀린 뒤 다시 검증된다.
- 카드 메모(사람의 답, Amend·변경 요청)는 attempt workflow를 시작한 뒤에 ladder에서 지운다. 지울 때는 payload로 보낸 만큼만 지워 그사이 더해진 메모를 남긴다. 재시작 recover는 시작하지 못한 attempt를 저장된 메모와 함께 제출하고 메모를 지우지 않는다. 메모가 두 번 전달될 수는 있어도 잃지 않는다.
- 상세 검증 범위와 알려진 한계: [kanban-orchestration.md](kanban-orchestration.md) "전체 흐름 검증", "알려진 한계".

### 드래그는 의도, 상태는 서버 (2026-10-18)

- 화면의 카드 이동과 백엔드의 상태 전이는 다른 개념이다. 보드는 드롭을 사용자 의도 하나로 바꿔 보내고, 카드 상태는 owner만 정한다. 의도: `Reorder(cardId, at)`·`Requeue`·`Hold`·`Release`·`ChangeRequest(cardId, patch)`·`Cancel`(`BoardIntent`, `POST /api/sessions/:session/kanban`). 처리(`KanbanBoardActions.applyIntent`)는 기존 `editBoard`·`transitionCard`·`requeue`·`moveCard` 경로를 재사용한다. 의도가 카드 상태에 맞지 않으면 리터럴 reason으로 거절한다(`card_not_blocked`·`card_not_running`·`card_not_waiting`·`card_held`·`card_not_held`·`reorder_across_columns` 등, 409).
- 드롭 → 의도 매핑은 UI가 한다. 같은 열 = Reorder(카드 순위 = Plan 순서 = Goal 안 배정 순서, Goal 사이 round-robin은 그대로). 준비→백로그 = Hold, 보류 카드→준비 = Release, 막힘→준비 = Requeue(dead-letter면 같은 큐 item을 다시 열고, 아니면 실패 기록을 지우고 ready로). 진행 중 카드를 다른 열에 놓으면 이동하지 않고 수정 요청 작성을 묻는다. 진행 중·검증·판단 필요·완료·막힘 열로 놓는 것, 판단 필요·검증·완료 카드를 끄는 것은 매핑이 없어 드래그 중 비활성과 이유를 보인다. 판단 필요 카드는 판단 응답으로 처리한다.
- Reorder·ChangeRequest·Cancel은 어느 보드에서나, Requeue·Hold·Release는 카드를 배정하는 칸반 루프가 있을 때만 받는다(`not_kanban`).
- 낙관적 표시는 "요청 중" 표시일 뿐이다. 카드를 예상 위치에 요청 중 배지와 함께 두고, 응답 뒤 서버 보드로 다시 그린다. 거절되면 원위치와 알림.
- 보류: 카드 속성 `PlanStep.hold { by: BoardAuthor, at }`. 보류 카드는 의존이 끝나도 backlog에 남고(`notStartedStatus`), 루프는 ready 카드만 배정하므로 큐에 들어가지 않는다. Release하면 의존을 다시 따른다. 시작하지 않은 카드(backlog·ready)만 보류한다. 상태 이동처럼 Plan 버전은 그대로 두고, board revision에 작성자와 함께 남는다. 같은 id로 replan하면 계약 필드처럼 유지되고, Plan과 함께 저장되므로 재시작 뒤에도 유지된다. 상태 값이나 ladder 속성 대신 Plan 속성으로 둔 이유: backlog/ready를 정하는 곳(`notStartedStatus`)과 루프의 배정 기준(ready)이 이미 Plan이라 한 곳에서 판단되고, 보드·모델 텍스트·이력에 같은 값이 보인다.
- 사용자 전이 표(`userCardTransitions`)는 두지 않는다. 내부 전이는 `cardTransitions`가 계속 강제한다.

### 칸반 보드 화면 (2026-10-18)

- 채팅 안에는 요약(완료 진행률·열별 카드 수·판단/변경 요청 대기)만 두고, 보드는 전체 폭 Sheet로 연다(`?board=1`, btw 패널과 같은 query 상태 방식). 카드 상세·편집·판단 응답은 오른쪽 peek Sheet(`?card=…`, inbox 링크와 같은 키)에서 하고 Esc로 닫는다.
- Linear 이슈 보드와 비슷하게 동작한다: 7개 열을 한 화면에(좁은 화면은 열 단위 가로 스냅), 열 헤더(상태 아이콘·이름·수) 고정과 열별 세로 스크롤, 열 접기(브라우저별 저장), 간결한 카드(식별자·제목·상태 아이콘·위험·보류·대기·의존 수·작성자 아바타), 드래그 오버레이와 열 하이라이트, 놓을 수 없는 열은 흐리게 하고 이유 표시, 오케스트레이터 이동은 애니메이션 없이 반영.
- 드래그는 dnd-kit(core 6.3.1·sortable 10.0.0·utilities 3.2.2). 마우스(5px)·터치(250ms 누름)·키보드(카드 손잡이에서 Space/Enter로 집고 화살표로 옮김)를 지원하고 스크린 리더 안내를 한국어로 낸다. 카드 자체의 Enter/Space는 peek를 열고, j/k/h/l·화살표는 카드 사이 포커스를 옮긴다. Base UI Dialog popup이 화살표 키 전파를 막으므로 키보드 드래그 중 화살표는 보드가 document로 넘긴다. 드래그 중 Esc는 카드만 되돌리고 보드는 닫지 않는다.

### 칸반을 SqlClient 전환 뒤의 main 위로 옮김 (2026-10-18)

- 사용자 결정: 슬라이스 커밋을 하나씩 rebase하지 않고 칸반 변경 전체를 main(SQL·worker·node:* 전환 완료) 위로 한 번에 옮긴다. 칸반 동작·결정은 바꾸지 않는다.
- 칸반 저장소(보드 조회 `Boards`, `human_decision` 닫힘 기록·inbox, Workflow의 작성자 기록·보드 변경 요청·보류·전이)는 공유 `SqlClient`로 쓴다. 한 세션의 보드 쓰기는 `Workflows`의 세션별 직렬화와 `withTransaction` 하나로 커밋되고, 변경 요청 id는 `RETURNING id`로 받는다.
- 저장소 실패는 오류 채널에 남긴다. `Boards.view`와 `Workflows`의 칸반 경로는 `WorkflowStorageError`, `HumanDecisions`의 저장소 실패는 `KanbanStorageFailed("decision")`다. 카드 큐 handler는 `WorkflowStorageError`를 `KanbanStorageFailed("card")`로 바꿔 큐 오류 스키마에 맞춘다. 답을 카드에 반영하는 durable activity와 `HumanDecisionExecution`은 `WorkflowStorageError`를 오류 스키마로 가진다(전에는 동기 throw로 defect였다).
- 기기 코어 수와 기본 worktree 위치의 홈 폴더는 `runtime/host-system.ts`의 Effect 값(`availableCores`, `homeDirectory`)으로 읽는다.

### 칸반 typed error와 오류 코드 (2026-10-18)

- 칸반 Effect의 예상 실패는 오류 채널에 남긴다. 저장소 오류(`KanbanStorageFailed`, `GoalScheduleStorageFailed`)는 리터럴 reason `Storage`(SQL·행 디코드, cause 보존)·`Encode`(owner가 만든 값의 인코딩)·`Missing`(방금 저장하거나 읽은 기록이 없음)을 가진다. 예전 `orDie`·`Effect.die`가 이 reason으로 바뀌었다. 판단 답의 카드 이동이 실패하면 `Effect.ignore`로 삼키지 않고 `WorkflowStorageError`로 돌려준다(답은 저장돼 있고 카드는 `human_decision`에 남는다). 보호 브랜치 이름이 틀리면 `GoalScheduleRefused("invalid_branch")`, 동시 실행 수가 범위 밖이면 `KanbanSettingsRefused("concurrency_out_of_range")`다.
- `die`로 남기는 기준: 오류 채널이 없는 곳만 남긴다. 큐 item 정산(`persisted-queue-store.ts`의 `settle`)은 store 계약상 실패할 수 없는 Scope finalizer라 로그를 남긴 뒤 `orDie`한다. 행은 이 owner가 잡은 채로 남고 다음 시작 때 풀린다.
- 백그라운드 단계(보드 한 번 보기, 카드 통합, merge queue 단계)는 typed 실패만 끝내고 다음 보기에서 다시 한다(`stopLogged`). 결함과 interruption은 덮지 않는다. 결함은 로그를 남기고 그 fiber의 exit에 남으므로, 결함이 난 보드 루프는 멈추고 owner 재시작이나 `Start`로 다시 돈다. 로그에는 오류 태그만 남기고 cause(경로·명령 출력·SQL)는 남기지 않는다.
- 카드 보류 사유(`kanban_cards.reason`)와 실패는 닫힌 태그 유니온이다(`kanban/failures.ts`): `CardHoldReason`(RetryBackoff·ReplanRequested·RepeatedFailure·MergeConflict·UncertainEffect·DeadLettered·GoalChanged·UpstreamRegressed), `CardFailure`(Agent{code}·Worktree{reason}·Verification{verdict}·GoalBranchKeptMoving·Defect), `VerdictFailure`(Rejected{note}·NoVerdict·NotFinished·ModelSelectionRequired·Unavailable). 알 수 없는 원인은 `Defect` 하나로 모은다. 모델이 쓴 문장(검증 의견, Goal 변경 판단)은 `note`에만 두고 분기에 쓰지 않는다. 보드는 태그로 문구를 고르고 note는 "검증 의견"으로 따로 보인다. `reason.startsWith(...)` 분기는 태그 비교로 바꿨다. 칸반은 GitHub 릴리즈 전이라 컬럼 의미만 바꾸고 마이그레이션은 두지 않는다. `GoalMergeState.VerifyFailed`도 `verdict: VerdictFailure`를 가진다.
- 칸반 route(`/api/sessions/:session/{kanban,board,decisions}`, `/api/projects/:project/{kanban,decisions}`, `/api/settings/kanban`)는 `.server/kanban-failures.ts`의 표 하나로 태그·reason을 HTTP 상태와 코드로 바꾼다. 표에 없는 오류 타입이 오류 채널에 있으면 타입 오류다. 응답에는 코드만 싣고 cause는 싣지 않는다.

| 오류(태그·reason)                                                    | 상태        | 코드                                      |
| -------------------------------------------------------------------- | ----------- | ----------------------------------------- |
| `SessionNotFound`, `ProjectNotFound`                                 | 404         | `session_not_found`, `project_not_found`  |
| `KanbanActionRefused`, `BoardEditRefused`, `KanbanStartRefused`      | 409         | 각 reason                                 |
| `GoalScheduleRefused` (`invalid_branch`)                             | 400         | `invalid_kanban_settings`                 |
| `GoalScheduleRefused` (그 밖)                                        | 409         | 각 reason                                 |
| `HumanDecisionRefused`                                               | 404·400·409 | 각 reason (전과 같음)                     |
| `PlanDependenciesRejected`                                           | 422         | `plan_dependencies_rejected`              |
| `PersistedQueueItemsFailed` (`NotFound`·`NotDeadLettered`)           | 409         | `queue_item_changed`                      |
| `CardWorktreeFailed` (`InUse`)                                       | 409         | `worktree_in_use`                         |
| `KanbanSettingsRefused`, 요청 본문 읽기 실패                         | 400         | `invalid_kanban_settings`, `invalid_json` |
| `CardWorktreeFailed` (그 밖)                                         | 500         | `worktree_failed`                         |
| `KanbanStorageFailed`, `PersistedQueueItemsFailed` (`StorageFailed`) | 500         | `kanban_storage_failed`                   |
| `WorkflowStorageError`                                               | 500         | `workflow_storage_failed`                 |
| `GoalScheduleStorageFailed`                                          | 500         | `schedule_storage_failed`                 |
| `GlobalConfigFailed`                                                 | 500         | `settings_failed`                         |
| `SqlError`·`SchemaError`(세션·프로젝트 조회)                         | 500         | `storage_failed`                          |

- 보드·판단·설정 화면은 응답 코드(`ApiError.code`)로 문구를 고르고, 오류를 문자열로 바꿔 보이지 않는다.

### Work Trace 축소와 heartbeat·fatal 기록 (2026-10-21)

- 사용자 결정: 사용자가 Work Trace에서 알고 싶은 것은 "지금 어디쯤 하고 있나"다. 세밀한 재개 스냅샷과 이력은 저장하지 않는다. 실패한 작업은 task 단위로 다시 실행한다.
- 진행 위치는 Orca처럼 heartbeat로 보인다. 자식 에이전트와 백그라운드 작업은 attempt 행에 상태(`working`·`idle`·`waiting`), 현재 단계 한 줄, 마지막 활동 시각만 덮어쓴다. 이력은 쌓지 않는다. 실행 fiber가 살아 있는 동안 10초마다 시각을 갱신한다.
- `events/app-events.ts`의 `heartbeatMs`는 SSE 연결 유지 프레임이지 에이전트 생존 신호가 아니다. 그 값은 재사용하지 않고, scope에 묶은 `Effect.forever(sleep → 작업)` 패턴만 따른다.
- 사용자 결정: heartbeat가 끊기거나 프로세스가 종료되면 fatal로 판정한다. 60초 넘게 갱신이 없는 live attempt는 store의 watchdog이 `HeartbeatLost`로 실패 처리한다. 자식 런타임의 defect는 `AgentCrashed`, 모델 오류는 `ModelRunError`, 스트림 실패는 `ModelStreamFailed`다. 외부 ACP 에이전트의 실패·연결 끊김은 `ExternalAgentFailed{code}`다. 셸 명령의 비정상 종료와 시간 초과는 `ProcessExited{exitCode, signal}`·`ProcessTimedOut`이다. 결과 없는 백그라운드 실패는 `OperationFailed`, 결과 저장 실패는 `ResultStorageFailed`, 서버 재시작은 `ServerRestarted`다.
- 실패는 리터럴 태그 유니온 `AttemptFailureReason`과 단계(`start`·`model`·`tool`·`approval`·`finish`·`process`·`restart`)로 attempt에 저장한다. 같은 값을 종료 이벤트와 부모 알림 payload에 싣고, 메시지 카드와 Work Trace 패널에 보인다. 오류 본문·경로·공급자 텍스트는 저장하지 않는다. 어떤 비정상 종료도 `running`으로 남거나 조용히 사라지지 않게 한다.
- 함께 고친 버그: 외부 에이전트가 `failed`·`disconnected`·`unavailable`로 끝나거나 백그라운드 셸이 실패해도 Work Trace에는 완료로 남았다. 이제 결과 보고서는 그대로 조회할 수 있고 attempt는 실패로 기록한다.
- 재시도: 서버 재시작 뒤 자동 재개는 하지 않는다. 화면의 "다시 시도"는 `work_tasks.retry_requested_at`에 요청을 남기고, 다음 부모 run 하나가 가져가 새 attempt를 시작한다. 부모 모델의 `resume_subagent`도 같은 task 재실행이다. 끝나지 않은 도구 호출은 attempt의 `pending_tool_call_ids`로 알고, 이런 task는 확인 없이 다시 돌리지 않는다.
- `run_events`에는 수명 주기 이벤트(queued·started·approval·steered·interrupted·completed·failed·cancelled·resume_requested)만 남긴다. SSE cursor 용도다. heartbeat 변화는 이벤트를 쓰지 않고 메모리 알림으로 SSE `progress` 프레임만 보낸다.
- 사용자 결정: 스냅샷·이력 용도 테이블은 DB에서 지운다. 제거한 것은 `work_checkpoints`, `evidence_refs`, `report_adoptions`, `work_recovery_jobs`와 잔여 `_v2`·`_v3`이다. 0.0.17 릴리즈에 포함됐으므로 예전 마이그레이션은 두고 새 마이그레이션에서 `DROP TABLE IF EXISTS`로 지운다. 미해결 도구 호출, 대기 중인 재시도 요청, 재시작 실패는 먼저 새 열로 옮긴다.
- 실제 의존성을 확인해 남긴 것: `work_tasks`, `agent_invocations`, `agent_run_attempts`(heartbeat와 실패 원인), `run_events`(SSE cursor), `work_artifacts`(자식의 파일 쓰기 결과), `parent_notification_holds`(취소 뒤 자동 재개 금지), `parent_notifications`, `final_answer_*`, `lifecycle_operations`·`purge_receipts`(삭제 영수증).
- `final_answer_sources`는 claim·task·attempt만 기록한다. 기억 승격은 evidence를 더 검증하지 않고 채택된 claim만 확인한다. 예전 승격의 evidence id는 `memory_candidate_evidence`에 이력으로만 남긴다.
- 칸반 카드 run의 fence는 `pending_tool_call_ids`가 남은 attempt를 막는다. 제보 묶음의 Work Trace 항목에는 실패 태그를 함께 싣는다.
- Goal worker의 실패는 이미 chat run 코드(`worker_execution_failed`)로 보이므로 이번 범위에 넣지 않는다.

## 기억·검색·평가

### 기억 보강: llm-interpret (2026-09-14)

- 사용자, assistant 발언만 해석한다. 도구 결과, 문서는 증거일 뿐 주장이 아니다.
- 해석은 답변이 끝난 뒤 백그라운드에서 한다(인덱싱 다음). 가장 최근에 대기 중인 발언이 있는 세션부터(그 안에서는 오래된 순) 처리해, 밀린 옛 발언보다 방금 대화가 먼저 반영되게 한다. 사용자가 고른 모델을 가장 낮은 추론 강도로, 도구 없는 일회용 스레드에서 부른다. 한 번에 세션 하나의 발언 최대 8개, 실행당 5묶음까지만 해서 밀린 작업이 모델을 오래 쓰지 않게 한다. 로그인, 모델 선택 전에는 기다리고, 실패는 3번까지 다시 한 뒤 `failed`로 둔다. 검색은 해석과 무관하게 동작한다.
- 결과: 주제(프로젝트마다 이름이 같은 `topic` 노드 하나, `about` edge), `corrects`, `retracts`, `related` edge. 모델은 코드가 건넨 후보 발언(같은 세션 최근 발언 + 같은 프로젝트 검색 결과, 해당 발언보다 앞선 것만) 안에서만 연결할 수 있다.
- 권위: 정정과 취소는 사용자 발언에서만 만든다. assistant가 "사실은 이렇다"고 해도 사용자 결정을 바꾸지 않는다.
- 모호한 대상은 확인(R07): 대상이 분명하면 edge로 반영하고, 분명하지 않으면 edge를 만들지 않고 `interpretations`에 `unconfirmed`로 남긴다. `find_memory`(`unconfirmedChallenges`)와 `trace_evidence`(`unconfirmed`)가 보여주고, 모델은 사용자에게 묻는다.
- 자동 해석과 확정을 구분한다: 모든 해석은 이유, 모델과 함께 `interpretations`에 남고 edge의 origin은 `llm`이다. 원문만 증거이며, 아직 해석되지 않은 발언 수(`uninterpreted`)를 검색 결과에 함께 준다. 정정이 없다는 것이 정정 부재의 증거가 아니다.
- (2026-10-14 "기억 범위"로 대체: 기본 끔) 교차 프로젝트 회상(R08): 기본 켬. 사이드바의 "다른 프로젝트에서 이 기억 찾기" 스위치로 프로젝트마다 끈다(끄면 다른 프로젝트 대화에서 이 프로젝트 기억을 검색하지 않음). 결과에는 출처 프로젝트 이름을 붙이고, 다른 프로젝트 기억은 여기서의 승인, 권한이 되지 않는다고 모델 지침에 적는다.
- PRD의 TopicModelRevision(주제 모델 개정 이력)은 두지 않는다. 주제는 이름으로만 합쳐지고, 잘못 붙은 주제는 원문 증거보다 약한 단서로만 쓰인다.

### 기억 (2026-09-15)

- 근거를 추적할 수 있도록 사용자, assistant, tool call, tool result를 모두 수정 불가 노드로 저장한다.
- 채팅은 그래프 구조를 가진다: 저장 시 구조 edge(`next`, `reply`, `calls`, `returns`, `touches`), 이후 LLM 해석(`llm-interpret`)으로 의미 edge(about, corrects, retracts, related)를 보강한다.
- 검색은 turbovec 벡터 순위 + SQLite FTS trigram 순위 + Kiwi 형태소 순위(아래 "Kiwi 형태소 검색")를 RRF(k=60)로 합친 뒤 그래프를 탐색한다.
- 벡터 검색은 허용된 프로젝트의 인덱싱된 노드 ID만 turbovec 후보로 넘겨 순위를 매긴다(2026-09-25). 전체 인덱스의 상위 k개를 뽑은 뒤 프로젝트를 걸러내면 다른 프로젝트의 벡터가 결과 자리를 차지해 허용된 기억을 놓친다.
- 임베딩은 로컬 모델 `ibm-granite/granite-embedding-97m-multilingual-r2`의 quint8 파일(CLS pooling)이다. 한 노드는 앞 2048토큰까지 임베딩하고, 배치는 토큰 길이로 나눈다(아래 "메모리"). 모델 파일은 `~/.context-generactive-agent/models`.

### Kiwi 형태소 검색 (2026-09-15)

- 기억 검색에 세 번째 순위를 더한다: Kiwi(kiwi-nlp 0.24.0 WASM, cong base 모델)로 뽑은 검색어를 `nodes_morph`(FTS5 unicode61)에 넣고 BM25로 순위를 매겨, 벡터, trigram 순위와 함께 RRF로 합친다. 조사와 어미가 달라도("로그 형식을 정했었지" ↔ "로그 포맷은 … 정했습니다") 같은 명사와 어간으로 만난다.
- 검색어: 일반명사와 고유명사, 수사, 동사와 형용사 어간, 어근, 한자. `하`, `되`, `있`, `없`, `어떻` 같은 거의 모든 문장에 나오는 어간은 뺀다. 띄어 쓰지 않은 명사 연속은 합친 말도 넣는다("데이터 베이스" → "데이터베이스"). 라틴 문자와 숫자는 Kiwi가 가끔 이상하게 자르므로("Grafana" → "Gr"+"afana") 원문에서 직접 뽑는다.
- 모델(압축 해제 104 MB)은 처음 필요할 때 GitHub 릴리스에서 받아 sha256을 확인하고, 경로 검사 후 임시 디렉터리에 풀어 `<저장 루트>/models/kiwi-0.24.0`으로 옮긴다.
- Kiwi는 worker thread에서 돌고, 처음 쓸 때 띄운 뒤 계속 둔다. 모델을 만드는 순간 약 900 MB까지 오르고 약 240 MB로 내려앉는다(macOS physical footprint). 요청이 없는 worker는 프로세스를 붙잡지 않는다. 쉬는 worker를 끝내는 방식은 메모리가 줄지 않아 뺐다(아래 "메모리").
- 검색은 Kiwi 적재를 기다리지 않는다. 아직 준비되지 않았으면 적재를 시작하고 형태소 순위 없이 검색하며 `degraded`에 `morph`를 넣는다. 분석은 답변이 끝난 뒤 임베딩 인덱싱 다음에 백그라운드로 하고, 노드마다 분석기 identity를 기록해 한 번만 한다.
- 평가: `packages/memory-agent/eval/recall.ts`(`vp run eval:recall`). 한국어 발언 45개(9개 대화, 겹치는 낱말이 있는 방해 발언 포함)와 조사와 어미, 낱말을 바꾼 질문 32개. 실제 granite 임베딩 + 실제 Kiwi:

  | 구성                  | top-1 | top-3 | top-5 |   MRR |
  | --------------------- | ----: | ----: | ----: | ----: |
  | 벡터 + trigram        | 24/32 | 29/32 | 31/32 | 0.832 |
  | 벡터 + trigram + Kiwi | 25/32 | 29/32 | 30/32 | 0.852 |
  | trigram               | 14/32 | 19/32 | 20/32 | 0.526 |
  | trigram + Kiwi        | 21/32 | 27/32 | 29/32 | 0.760 |

- 해석: 임베딩이 있으면 이 세트에서 이득은 작다(질문 1개 차이). 임베딩 모델을 아직 받지 못했거나 적재 중이거나 적재에 실패한 동안에는 크게 좋아진다. 뜻이 같고 낱말이 다른 질문("주 DB" ↔ "메인 데이터베이스", "되돌리는 방법" ↔ "롤백")은 여전히 임베딩 몫이다.
- 형태소 순위가 있을 때 trigram 순위를 빼는 안(MRR 0.857)도 쟀지만 차이가 질문 하나 수준이고, trigram은 코드 식별자, 경로의 부분 문자열을 찾으므로 셋을 모두 쓴다.
- Kiwi 색인을 유지한다(2026-09-15). 메모리(약 240 MB)를 줄이려고 검토한 대안은 모두 색인보다 낮았다. quint8 임베딩 기준으로는 Kiwi 없이 0.814, 있으면 0.831이다.
  - 벡터가 빠질 때만 켜기: 그 순간 색인이 없어 모든 발언을 분석해야 하고, 벡터가 통째로 빠지는 경우(모델을 받거나 올리지 못함)는 Kiwi 모델도 받지 못하기 쉬우며, worker를 끝내도 메모리가 돌아오지 않아 택하지 않았다.
  - 벡터 없이 잰 대안: 질문만 Kiwi 검색어로 바꿔 trigram에 넘기기 MRR 0.703, 모델 없이 규칙으로 조사만 떼기 0.665(색인 0.760, trigram만 0.526).
  - WASM SIMD: kiwi-nlp 0.24.0이 최신이고, Kiwi의 WASM 빌드는 SIMD 없는 `ArchType::none`만 넣는다. 양자화 커널은 SSE4.1 이상, NEON에만 있어 cong 모델은 불러올 때 실수형으로 풀린다(시작 때 "Quantization is not supported" 경고, 결과는 같음).

### 메모리 (2026-09-15)

- 측정은 `packages/memory-agent/eval/memory.ts`(`node --expose-gc --no-warnings eval/memory.ts`)로 한다. 시나리오마다 새 프로세스를 띄워 macOS physical footprint(`footprint`)를 잰다. RSS는 해제된 메모리가 남아 보이고, 메모리가 부족할 때 수백 MB씩 흔들려 쓰지 않는다.
- 임베딩 순간 최대치를 막는다. 배치는 가장 긴 텍스트 길이로 채워지고, 어텐션 메모리는 길이의 제곱으로 는다. 예전 설정(최대 8192토큰, 16개씩)에서는 긴 도구 결과 하나가 16 × 8192토큰 계산을 만들 수 있었다(4096토큰 하나가 이미 +650 MB).
  - 한 노드는 앞 2048토큰까지만 임베딩한다. 원문 전체는 노드, trigram 검색, Kiwi 검색에 그대로 남는다.
  - 텍스트를 길이순으로 정렬하고, 배치를 개수 16 이하, 개수 × 가장 긴 길이² ≤ 2048²로 나눈다. 짧은 글 16개는 한 배치, 긴 글은 혼자다. 결과는 원래 순서로 돌려준다.
  - ONNX CPU 메모리 arena를 끈다. 한 배치의 최대 할당을 다음 배치까지 붙잡지 않게 하기 위해서다.
  - 측정: 긴 글 1개 + 짧은 글 15개가 fp32 기준 최대 약 2.1 GB, quint8 기준 약 1.3 GB로 묶인다.
- quint8을 기본 임베딩 모델로 쓴다. 같은 모델이 공개한 `onnx/model_quint8_avx2.onnx`다.

  |                                   |    fp32 | quint8 |
  | --------------------------------- | ------: | -----: |
  | 짧은 글 16개 최대 footprint       | 1787 MB | 756 MB |
  | 회상 평가 MRR (벡터+trigram+Kiwi) |   0.852 |  0.831 |
  | 회상 평가 top-3                   |   29/32 |  29/32 |
  | 인덱싱 시간(45문장)               |   3.5초 |  2.7초 |
  - 받는 파일도 390 MB에서 98 MB로 준다. 임베더 identity가 바뀌어 기존 벡터는 다시 인덱싱된다.
  - quint8은 활성값 양자화 범위를 배치마다 정한다. 그래서 같은 문장도 함께 묶인 문장에 따라 벡터가 조금 달라진다(코사인 약 0.986). 검색 순위에는 영향이 작다.

- 쉬는 동안 모델을 내리는 방식은 쓰지 않는다. 측정 결과 메모리 회수 효과가 작거나 없었다.
  - 같은 프로세스에서 세션을 해제하면 quint8 기준 약 40 MB만 돌아왔다. 다시 로드할 때마다 약 12 MB씩 늘었다.
  - worker thread에서 돌리고 끝내도 fp32 1726 → 1170 MB, quint8 702 → 621 MB였다. onnxruntime의 네이티브 메모리가 프로세스에 남는다. Kiwi worker는 끝내도 줄지 않았다(234 → 234 MB).
  - 그래서 임베딩 모델과 Kiwi는 한 번 띄우면 계속 둔다. 쉬는 동안 메모리를 실제로 돌려받으려면 모델을 별도 프로세스로 띄워야 한다. 후속 과제로 둔다(시작 1-2초와 IPC가 늘어난다).

### 임베딩 worker thread (2026-09-16)

- 임베딩 모델(transformers.js)은 Kiwi처럼 서버 프로세스 안의 worker thread(`embed-worker.ts`)에서 돌린다. 처음 임베딩할 때 띄우고 계속 둔다. 별도 프로세스로 옮기지는 않는다.
  - onnxruntime-node(1.24.3)의 `run`은 `setImmediate` 안에서 네이티브 추론을 동기로 부른다. 메인 스레드에서 돌리면 배치 하나가 도는 동안 HTTP 요청이 모두 기다린다.
  - 실측: 가져오기가 켜진 서버를 시작하자 밀린 노드 약 1,140개를 한 번에 임베딩했고, 그동안 메인 스레드가 약 74초 동안 추론에 묶였다. 설정 API가 6-21초 걸렸고, 임베딩이 끝난 뒤에는 3-50ms였다.
  - 같은 300개(약 2,000토큰짜리 30개 포함)를 임베딩할 때 이벤트 루프 지연 p99가 637ms에서 13ms로 줄었다. 걸린 시간은 같다(약 20초).
  - worker는 토큰 수 세기와 배치 임베딩(정규화 전 CLS 행)만 맡는다. 배치 나누기와 정규화는 메인 스레드의 `planBatches`, `normalize`가 한다. 모델 적재가 실패하면 worker를 끝내고, 다음 요청이 새 worker로 다시 시도한다.
  - worker 스크립트 위치는 `runtimeWorker`가 정한다. 저장소에서는 package exports(`memory-agent/embed-worker`, `memory-agent/kiwi-worker`), 실행 파일에서는 runtime 폴더다. `scripts/package.ts`가 두 스크립트를 runtime 폴더에 복사한다.

### 임베딩 실행 방식 고르기 (2026-09-16)

- 메모리 여유에 따라 임베딩 장치를 고른다. 실행 방식은 `자동`(기본), `CPU`, `GPU` 중 하나로, 전역 설정(`config.json`의 `embeddingDevice`)에 둔다.
  - CPU 모드: quint8 모델을 CPU에서 돌린다(전과 같음).
  - GPU 모드: fp32 원본 모델을 WebGPU에서 돌리고, WebGPU가 안 되면 같은 fp32를 CPU에서 돌린다. 벡터는 어느 쪽이든 같다(코사인 0.9999 이상).
  - 자동: 물리 메모리가 16GB 이상이고 WebGPU 확인에 성공했으면 GPU 모드, 아니면 CPU 모드다.
- WebGPU 확인은 한 번만 하고 기억한다(`gpuCheck`: 성공/실패, 시각, 실패 이유). fp32 모델을 따로 worker에 올려 짧은 텍스트를 한 번 돌려 본다. 처음이면 모델(약 390MB)을 내려받는다. 이 기기에서 약 5초 걸렸다.
  - 시작할 때 확인하는 경우: 확인 결과가 없고, `GPU`를 골랐거나 `자동`이면서 메모리가 16GB 이상일 때. 백그라운드에서 돌아 시작을 막지 않는다.
  - 설정의 "다시 확인"으로 드라이버나 하드웨어가 바뀐 기기에서 다시 볼 수 있다.
  - 로컬 모델이 아닌 임베더(테스트, 평가)에서는 확인하지 않는다.
- 바꾼 방식은 다음 시작부터 적용한다. 실행 중인 worker와 벡터 인덱스를 갈아 끼우지 않는다.
  - 두 모드는 모델이 달라 임베더 식별자(`…@quint8/…`, `…@fp32/…`)가 다르고, 벡터 인덱스와 `node_vectors`도 식별자별로 따로다. 새 모드로 처음 시작하면 벡터를 처음부터 만들고(그동안 글자 검색과 형태소 검색은 된다), 되돌리면 전에 만든 것을 이어 쓴다.
  - worker는 처음 적재가 끝나면 실제로 쓴 장치를 알려 준다(`loaded`). 설정 화면은 이것으로 "GPU 모드지만 CPU에서 도는 중"을 구분한다.
- 설정의 "기억" 탭에 보이는 것: 고른 방식, 지금 도는 방식과 장치, 다음 시작 때의 방식(다르면 안내), 메모리와 기준, WebGPU 확인 결과, 아직 임베딩하지 않은 노드 수. 확인 중이거나 남은 노드가 있으면 3초마다 다시 묻는다. API는 `GET/POST /api/settings/embedding`(`choose`, `check`)이다.
- 실제 앱에서 확인(2026-09-17): 메모리 16GB 기기에서 자동으로 두고 다시 시작하자 GPU(WebGPU) 모드로 임베딩했다.

### 대량 쓰기와 FTS trigram 색인 (2026-09-17)

- SQLite 연결마다 페이지 캐시를 64MiB까지 쓴다(`PRAGMA cache_size = -65536`, 기본 2MiB). 대량 쓰기의 대부분은 FTS trigram 색인 갱신이고, 이 갱신이 색인 페이지를 많이 읽고 다시 쓴다. 캐시는 상한이라 쓰는 만큼만 메모리를 차지한다.
  - 실측(이 기기의 실제 노드 텍스트로 새 DB에 200개씩 쓰기, 노드 입력, edge, 가져오기 표시 포함):

    | 노드  | 텍스트 | 기본(2MiB) | 16MiB  | 64MiB  |
    | ----- | ------ | ---------- | ------ | ------ |
    | 1.2만 | 16.5MB | 8.96초     | 7.35초 | 7.27초 |
    | 4만   | 54.3MB | 32.1초     | 26.9초 | 25.9초 |

  - 같은 조건에서 FTS를 빼면 쓰기는 노드 6000개에 0.3초(FTS 포함 5.1초)다. 쓰기 비용의 94%가 trigram 색인이다.
- 살펴보고 바꾸지 않은 것(노드 6000개, 텍스트 12.9MB 기준):
  - `detail=none`/`detail=column`: 쓰기 −30-36%, DB 크기 −40-54%. 대신 구문 검색(3글자 넘는 검색어)이 안 된다. LIKE로 찾으면 결과 집합은 같지만, 순위를 매기려고 전부 모으면 검색이 20-40ms로 지금(1.5-2.5ms)보다 10-25배 느리고, bm25를 못 써서 상위 20개가 지금과 32%만 겹친다.
  - FTS5 `automerge=0`(−17%, 병합을 미룰 뿐이고 조각이 쌓임), `hashsize` 16MiB(−8%), `crisismerge` 64(−6%), `pgsz` 8000(−7%): 효과가 작거나 측정 잡음 수준이다.
- 색인할 텍스트 길이 상한(검토 후 보류, 아래 "글자 검색이 맡는 일"). 앞 2만 자만 색인하면 쓰기 −35%(DB 크기 −24%), 8천 자면 −44%(−31%)다. 실제 DB에서 2만 자를 넘는 노드는 147개(대부분 도구 결과, 최대 50만 자)이고, 넘는 부분이 텍스트의 24%(8천 자 기준 366개, 39%)다. 그 뒷부분은 글자 검색으로 찾을 수 없게 된다(임베딩은 이미 앞 2048토큰만 본다).

### 글자 검색(trigram)이 맡는 일 (2026-09-17)

- trigram 색인을 빼거나 줄이기 전에, 벡터만 쓰는 구성과 코드 작업 기록을 묻는 질문을 평가에 더해 쟀다. `MemorySearch.withoutText`는 글자 순위(trigram, 2글자 부분 문자열)를 끈 검색으로, 평가에서만 쓴다.
- 회상 평가(`vp run eval:recall`, MRR). 기술 세트(`eval/recall-technical.ts`)는 도구 결과, 파일 내용, 명령 28개와 질문 27개다. 식별자를 그대로 묻는 질문, 한국어로 풀어 묻는 질문, 임베딩이 읽는 앞 2048토큰 뒤에 답이 있는 긴 로그를 섞었다.

  | 구성                          | 결정 문장 | 기술 기록 |
  | ----------------------------- | --------: | --------: |
  | 벡터 + trigram + Kiwi         |     0.852 |     0.938 |
  | 벡터 + Kiwi                   |     0.857 |     0.898 |
  | 벡터                          |     0.870 |     0.898 |
  | 벡터(quint8) + trigram + Kiwi |     0.836 |     0.943 |
  | 벡터(quint8) + Kiwi           |     0.833 |     0.900 |
  | trigram + Kiwi                |     0.760 |     0.790 |
  | Kiwi                          |     0.794 |     0.741 |
  - 뜻으로 묻는 결정 문장은 벡터만으로 가장 높다. 기술 세트에서 trigram이 보탠 것은 주로 긴 로그 뒷부분이다(벡터만으로는 찾지 못하거나 4위).
  - 두 세트 모두 발언이 28-45개라 식별자가 겹치는 방해물이 적다.

- 실제 기억에서 식별자로 찾기(이 기기의 DB 복사본, 노드 1.35만 개, quint8 벡터와 Kiwi 색인 그대로). 도구 결과, 도구 호출, 답변에서 식별자 모양의 문자열(글자로 시작, 숫자, `_`, `-`, `/` 포함, 6-40자)을 골라, 그 문자열이 든 노드가 3개 이하인 것만 그대로 검색했다. 문자열과 원문은 출력하지 않았다.

  | 구성                  | 앞 4천 자 안 (50개) | 1만 2천 자 뒤 (28개) |
  | --------------------- | ------------------: | -------------------: |
  | 벡터 + trigram + Kiwi |  0.960 (top1 47/50) |    0.589 (top1 8/28) |
  | 벡터 + Kiwi           |               0.403 |                0.134 |
  | 벡터                  |               0.157 |                    0 |
  | trigram + Kiwi        |               0.990 |   1.000 (top1 28/28) |
  | Kiwi                  |               0.781 |                0.232 |
  - 임베딩은 비슷한 도구 출력 수천 개 사이에서 식별자 하나를 거의 가려내지 못한다. 문자열을 기억해서 찾는 검색은 trigram이 맡고, 임베딩이 읽지 않는 긴 출력 뒷부분은 trigram만 찾는다.

- trigram 색인을 유지하고, 길이 상한은 두지 않는 쪽을 권한다. 앞 8천 자나 2만 자만 색인하면 위 "1만 2천 자 뒤" 경우를 대부분 잃는다(벡터, Kiwi로는 MRR 0.13-0.23). 쓰기 비용은 페이지 캐시(위)와 가져오기 worker로 다룬다.
- 드러난 개선 여지: 뒷부분 식별자는 trigram만으로 28개 모두 1위인데, 벡터 순위와 RRF로 합치면 1위가 8개로 줄어든다(top5는 25개). 식별자 모양의 검색어에서 글자 순위를 더 믿게 하는 방안은 따로 잰 뒤 정한다.

### 발언만 임베딩 (2026-09-17)

- 벡터 색인에는 user, assistant, topic 노드만 넣는다(`embeddedKinds`). 도구 호출과 결과는 trigram, 형태소 순위로 찾고, 발언에서 `calls`, `returns` edge를 따라 닿는다(근거 추적은 `trace_evidence`, `read_evidence`).
  - 도구 노드는 이 기기 기억의 85%(1.15만 개)이고, 임베딩 입력(노드당 앞 약 6천 자 기준)의 95%다. 가져오기 뒤 임베딩 대기열이 대부분 사라진다.
  - 실제 기억 복사본 두 벌 비교(검색은 벡터 + trigram + Kiwi, MRR): 식별자로 찾기(앞 4천 자) 0.960 → 0.954, (1만 2천 자 뒤) 0.589 → 0.571, 기억에 섞은 결정 질문 0.639 → 0.673(top5 22 → 25/32), 기억에 섞은 기술 질문 0.741 → 0.722. 이 조건에서 trigram까지 빼면 기술 질문이 0.349로 떨어진다.
- 업그레이드: 마이그레이션이 도구 노드의 `node_vectors` 기록을 지우고, 벡터 색인을 열 때 기록 없는 노드의 벡터를 뺀다. 색인이 DB보다 앞선 경우(저장 뒤 커밋 전에 죽은 경우 포함)는 다시 만들지 않고 빼기만 한다. 실제 DB 복사본: 1.35만 개 → 1983개, 여는 데 0.2초, 재임베딩 없음(전부 다시 만들면 CPU quint8로 57초).
- 격리된 회상 평가(`vp run eval:recall`)에서 결정 세트는 그대로다. 기술 세트(발언 5개, 도구 노드 23개)는 벡터 + trigram + Kiwi가 0.938 → 0.730, 벡터 + trigram이 0.944 → 0.438로 떨어졌다.
  - 원인은 RRF 동점이다. 벡터 목록은 관련이 없어도 늘 k개를 채우므로, 글자 검색 1위인 도구 노드와 벡터 1위인 엉뚱한 발언이 같은 점수가 되고, 합칠 때 먼저 넣은 벡터 쪽이 앞선다(실패 대부분이 "정답 2위, 1위는 무관한 발언").
  - 실제 기억에서는 형태소 순위가 같은 도구 노드를 함께 올려 영향이 작았다(위 0.741 → 0.722). 벡터 순위의 유사도 하한이나 동점 처리를 따로 재서 정한다.

### 무언가를 정확히 가리키는 검색어 (2026-09-17)

- 검색어가 에러 코드, 경로, 파일 이름, 식별자, 버전, 해시, 포트를 담으면 trigram 순위를 앞에 두고 가중치 2로 합친다(`namesSomethingExactly`, `searchTuning.exactTextWeight`). 다른 검색어는 전처럼 벡터, trigram, 형태소를 같은 비중으로 합친다.
  - 벡터 순위는 관련이 없어도 k개를 채운다. 발언만 임베딩한 뒤로는 도구 출력이 벡터 순위에 없어서, 식별자로 찾은 도구 출력(글자 1위)이 가까운 발언(벡터 1위)과 동점이 되거나 밀렸다.
  - 판별: 공백으로 나눈 낱말 중 하나라도 글자나 숫자 사이에 `_`, `-`, `.`, `/`, `:`, `@`가 있거나, camelCase이거나, 글자와 숫자가 섞였거나, 5자 이상 대문자이거나, 3자리 이상 숫자면 해당한다. 평가의 결정 질문 32개는 하나도 해당하지 않고, 기술 질문은 식별자 질문 19개만 해당한다.
- 같은 실제 기억 복사본에서 한 번에 비교했다(quint8, Kiwi 포함, MRR과 1위 수). 기억에 섞은 결정 질문과 기술 질문은 모든 조합에서 같거나 거의 같았다.

  | 구성                      | 식별자, 앞 4천 자 | 식별자, 1만 2천 자 뒤 | 격리 기술 세트 |
  | ------------------------- | ----------------: | --------------------: | -------------: |
  | 전(벡터 먼저, 같은 비중)  |        0.960 (46) |            0.663 (14) |          0.711 |
  | 글자 먼저, 가중치 1       |        1.000 (50) |            0.982 (40) |          0.731 |
  | 글자 먼저, 가중치 2(채택) |        1.000 (50) |            0.988 (40) |          0.741 |
  | 글자 먼저, 가중치 3       |        1.000 (50) |            0.988 (40) |          0.741 |
  - 식별자 항목은 앞 4천 자 50개, 1만 2천 자 뒤 41개다. 기억이 늘어서 앞선 측정과 개수가 다르다.
  - 모든 검색어에서 글자를 앞에 두면 기억에 섞은 결정 질문이 0.673에서 0.536으로 떨어져서(다른 실행), 식별자 검색어로 한정했다. 가중치 3은 기억에 섞은 기술 질문이 0.704에서 0.698로 조금 낮았다.

- 벡터 유사도 하한은 두지 않는다. 맞는 발언의 코사인(중앙값 0.85, 하위 10% 0.76-0.78)과 관계없는 1위(중앙값 0.78-0.83, 상위 10% 0.82-0.86)가 크게 겹친다. 하한 0.82는 격리 세트를 조금 올렸지만(결정 0.799 → 0.820, 기술 0.711 → 0.772) 기억에 섞은 결정 질문을 0.549에서 0.500으로 떨어뜨렸다.
- 회상 평가(`vp run eval:recall`, 세트별 격리): 결정 세트는 그대로다(벡터 + trigram + Kiwi 0.852, quint8 0.836). 기술 세트는 0.730 → 0.759다. 남은 실패 대부분은 도구 출력에만 있는 내용을 뜻으로 묻는 질문 5개로, 발언만 임베딩한 대가다. 실제 대화에서는 보통 답변이 결과를 설명하고, 그 답변에서 edge로 닿는다.

### 임베딩 동의 사용자의 기억 그래프 자동 정리 (2026-10-02)

> 2026-10-14 대체: 아래 "기억 그래프 자동 정리를 모든 저장소에서"를 본다. 첫째 항목(임베딩 선택을 동의로 간주)과 넷째 항목(세션 간 정정을 `unconfirmed`로 내림)은 더 이상 적용하지 않는다.

- 임베딩 실행 방식을 직접 선택한 기록(`embeddingDevice`가 설정됨)을 자동 정리 동의로 간주한다. 명시적인 `auto` 선택도 포함하며, 기본값을 사용 중인 저장소에서는 실행하지 않는다. 설정 선택 직후와 앱 시작 시 저장소별로 실행한다.
- 기존 데이터는 최초 실행 시점의 `seq` 상한까지 한 번 순회한다. 버전과 커서를 저장하고 64개씩 처리하므로 중단 후 재개하며, 완료된 버전은 반복해서 전체를 읽지 않는다. 사용자의 그래프 상태에 맞춰 해당하는 항목만 수정한다.
- 역방향으로 가져온 도구 결과 근거 연결을 바로잡고, 빈 발화의 의미 연결을 제외한다. 빈 발화 때문에 생긴 토픽 중 다른 근거·사용자 기억·참조가 없는 토픽만 검색에서 제외한다. 원문 노드와 변경 전 연결·해석 상태는 보존한다.
- 기존 세션 간 `corrects`·`retracts` 해석은 동일한 결정임을 확인할 근거가 없어 `unconfirmed`로 내린다. 새 해석은 같은 프로젝트의 지속적인 결정을 명확하게 변경한 경우에만 세션 간 수정으로 적용한다.
- 정상 벡터는 재임베딩하지 않는다. 제외한 토픽의 벡터만 모델별 삭제 큐에 넣고, 현재 모델은 즉시 처리하고 다른 모델은 해당 인덱스를 열 때 처리한다. 파일 저장 후 DB 반영 전에 중단되어도 큐를 먼저 재개해 전체 인덱스 초기화를 피한다.
- 정리는 서비스 scope에 속한 fiber로 실행한다. 중복 실행은 semaphore로 직렬화하고, 인덱싱과 형태소 분석의 잠금은 배치 동안만 공유한다. 배치 사이에는 `Effect.yieldNow`로 다른 작업에 실행 기회를 준다.
- 검색은 의미 없는 노드를 후보 단계에서 제외한다. 빈 도구 호출 등은 그래프 탐색의 연결점으로 통과할 수 있지만 검색 결과에는 포함하지 않고, 탐색 예산에는 포함한다.

### 기억 그래프 자동 정리를 모든 저장소에서 (2026-10-14)

- 자동 정리는 동의 없이 모든 저장소에서 돈다. 남는 정리는 거꾸로 저장된 근거 연결 바로잡기, 빈 발화의 의미 연결 제외, 빈 발화 때문에만 생긴 토픽을 검색에서 빼기뿐이다. 모두 쓸모없는 것만 고치고 원문은 바꾸지 않아서, 끌 이유가 없다.
- 세션 간 `corrects`·`retracts`를 `unconfirmed`로 내리는 일은 하지 않는다. 사용자가 예상하기 어렵고 정정 기록을 숨기는 결과였기 때문이다. 버전 2는 시작할 때 버전 1이 이 이유만으로 내린 해석과 연결을 되돌린다. 출처나 대상이 빈 발화라서 내린 것은 그대로 둔다.
- 새 해석이 세션 간 수정을 적용하는 기준(같은 프로젝트의 지속적인 결정을 명확히 바꾼 경우)은 그대로다.
- 정리는 처음 실행할 때까지 저장된 기억만 한 번 순회한다. 그 뒤에 쓰는 기억은 현재 코드가 이런 결함 없이 쓴다.

### 대체된 파일 읽기를 검색에서 빼기 (2026-10-14)

- 노드 가지치기는 원문 삭제와 검색 제외를 나눈다. 원문은 근거라서 지우지 않고, 쓸모가 끝난 노드를 규칙으로 골라 검색에서만 뺀다. laya는 "이번 턴에 회상이 필요한가"를 판정하는 센서라서 노드별 가치 판정에 쓰지 않는다.
- 첫 규칙: 같은 프로젝트에서 같은 파일을 나중에 다시 읽었는데 sha256이 다르면, 이전 `read_file`·`read_outside_file` 결과를 `memory_graph_suppressed_nodes`(reason `superseded_read`)에 넣는다. 이제 없는 파일 내용이 검색과 그래프 확장에 섞이지 않는다. 내용이 같은 재읽기는 빼지 않는다.
  - 파일은 호출 인자의 ref로 맞추고, sha256은 결과 JSON에서 읽는다. 다른 에이전트에서 가져온 읽기는 sha256이 없어 대상이 아니다.
  - 기록할 때 같은 트랜잭션에서 적용하고, 그 전에 쌓인 기억은 그래프 정리 버전 3이 한 번 순회하며 적용한다.
  - 원문, `read_evidence`, 대화 기록은 그대로다. trigram·Kiwi 행은 물리적으로 지우지 않는다. 검색이 이미 `memory_graph_suppressed_nodes`로 거르고, 행을 지우면 세션 삭제의 FTS `delete`와 겹쳐 색인이 깨질 수 있다. 세션을 지울 때는 이 표의 행도 함께 지운다.
- 다음 후보(아직 하지 않음): 한 번도 조회되지 않았고 의미 연결이 없으며 오래된 노드, 보관한 대화의 사용자 주도 완전 삭제.

### RRSI local experiments (2026-10-05)

- Develop in the independent `context-generactive-agent-rrsi` clone on `feat/rrsi-local`; web 5174, backend 5181 and `.rrsi-local/runtime` are isolated from the original checkout.
- Reuse only the explicitly authorized local model connection and its endpoint-bound key. Do not copy conversation DBs or OAuth accounts. Experiments use the explicitly selected provider/model (OpenAI, Anthropic or any configured OpenAI-compatible endpoint), with no provider fallback. Subscription credentials remain in the host and are pinned for the experiment.
- Profile candidates are automatically adopted only after repeated baseline, cost/quality selection, validation and a once-used sealed suite. Existing Goals keep immutable pins. Code candidates require normal Git/PR review and a restart before adoption; Goal pins version profile configuration, not executable code.
- Evaluation runs the actual chat/memory path with deterministic embedding/morph fixtures in a network-disabled, credential-free Docker container. Host gateway pins the model/account, enforces the execution deadline and records token usage. This does not prove production embedding quality.
- Default automatic budget: 10 min idle, one run/day, 2 rounds with 2 candidates each, 30 minutes with no total token cap. Token usage remains an efficiency metric. Missing usage or incomplete evaluation prevents adoption.

### RRSI 평가 실패와 취소 기록 (2026-10-05)

- 원본 작업 감지·시간 제한·수동 중단·설정 변경·앱 종료에 따른 취소는 구체적인 취소 사유로 기록한다. 컨테이너 종료 오류가 이미 발생한 취소나 모델 요청 실패를 덮어쓰지 않게 한다.
- 공급자 응답에 유효한 `estimated_bytes`와 `limit_bytes`가 있고 추정치가 한도를 넘으면 메모리 제한으로 분류한다. 일반 HTTP 거절이나 알 수 없는 응답은 메모리 부족으로 추측하지 않는다. 원본 오류 본문·모델 ID·endpoint·자격증명은 실패 사유에 저장하지 않는다.
- 로컬 모델의 메모리 제한을 확인한 뒤 진단 개선을 먼저 진행했다. 사용자가 병렬 요청 없이 재평가를 요청해 원본 실행 작업이 비어 있는 상태에서 한 번 더 평가한다. 모델·서버 한도는 자동 변경하지 않으며, 측정되지 않은 품질 개선이나 코드 후보 채택을 주장하지 않는다.

### RRSI 설정 조회와 Effect 리팩터링 범위 (2026-10-05)

- 설정 조회가 진행 중이거나 실패해도 하네스 개선 페이지의 제목을 유지한다. 조회 오류와 재시도 버튼을 표시하며, 구버전 백엔드의 API 404에는 서버 재시작 안내를 제공한다. 기존 데이터의 갱신 실패도 숨기지 않는다.
- RRSI 전체 실행 흐름을 Effect·typed error로 리팩터링한다. 작업 소유권·동시성·취소·반복 감지·자원 종료를 실제 Scope와 Fiber로 구성하고 Promise나 타이머 비즈니스 로직을 겉으로 감싼 전환으로 끝내지 않는다. Effect와 typed error 지침은 `packages/memory-agent/AGENTS.md`에서 관리한다.
- 사용자 화면에서는 ‘동작 개선 실험’으로 표시한다. 활성 프로젝트·진행 중인 Goal의 직접 수정이 아니라 공통 작업 지침과 기억 검색 설정을 별도 과제로 비교해 새 Goal에 적용하는 과정임을 설명한다. 평가 비용, 단계, 적용된 변경을 구분하며 토큰 사용량을 개선의 증거로 표시하지 않는다.
- 유휴 감지·실행 작업·대기 메시지·최근 활동의 조회에서 `projects.hidden_at`이 있는 보관된 프로젝트를 제외한다. 기록과 기억은 유지한다. 소유 프로젝트를 확인할 수 없는 실행은 보수적으로 보호한다.

### 개선 실험의 결과와 실제 실행 검증 (2026-10-05)

- 사용자에게는 하네스라는 용어 대신 작업 지침과 기억 검색 설정을 설명한다. 현재 적용된 값, 이전 값, 평가 비용, 과제별 진행, 이번 평가에서 채택된 변경을 구분한다. 적용 대상은 새 Goal이며 진행 중인 Goal의 핀과 일반 채팅의 기본 설정은 유지한다.
- 활성 프로젝트는 실험의 입력 코퍼스가 아니라 실행 작업과 대기 메시지를 감지하는 대상이다. 보관된 프로젝트는 SQL 감지와 직접 채팅의 취소 알림 모두에서 제외한다.
- 과제 HTTP 실패, RUN_ERROR, 미완료 스트림과 인프라 오류는 정상 평가의 0점으로 취급하지 않는다. typed suite failure로 전파해 채택을 막고, 완료된 코드 검증 실패만 과제 점수로 남긴다.
- 모델을 호출했다는 사실과 평가를 통해 설정을 개선했다는 사실을 구분한다. 실평가가 후보 생성에 도달하지 못한 경우 모의 제어 흐름 검증을 실제 품질 향상으로 보고하지 않는다.

- 정상 평가의 영역별 0점은 개선 대상이므로 후보 생성 전에 중단하지 않는다. 기존 채택 기준과 코딩·기억 회귀 방어는 유지한다. 실제 실행 오류는 typed failure로 중단시켜 정상적인 낮은 성능과 구분한다.

### 로컬 multilingual recall sensor S4 판정 (2026-10-06)

- 승인한 활성화 게이트를 적용한 현재 FP32/cold-process 평가에서는 S5 자동 검색을 진행하지 않는다. 측정 결과와 한계는 [docs/laya-recall-s4.md](laya-recall-s4.md)에 기록한다.
- validation 선택 threshold의 전체 필요한 근거 회수는 4/5, 작은 holdout에서는 0/1이다. 검색을 실행하면 기존 project-only 검색은 gold를 회수하지만 센서가 정정 질문의 검색을 생략한다. 작은 합성 표본과 사후 작성 heuristic으로 일반적인 모델 우열을 확정하지 않는다.
- cold 전체 p95 약 4.92초, 단독 warm 긴 입력 p95 약 1.12초로 예산을 초과한다. 단독 warm 짧은 입력만 약 174ms이며 이것으로 production turn 비용 충족을 주장하지 않는다. 답변 출처 정확도·전력·완전한 자원 모니터링은 미확인이다.
- 모델은 앱 외부 실험 경로에 두고 eval adapter는 기본 비활성으로 유지한다. Clef로 후보를 변경하거나 기준을 완화하지 않는다. 새 활성화 시도는 별도 설계·평가 Plan 확인이 필요하다.

### 로컬 multilingual recall sensor 평가 (2026-10-06)

- 우선 실험 후보는 Node/TypeScript `@receptron/laya`의 `subfolder: "multilingual"` 경로다. README의 옵션 지원과 사용자 머신에서의 실제 번들 로딩 성공은 구분한다.
- Python–ONNX 출력 일치는 필수 활성화 게이트에서 제외한다. 이상 출력이 관찰될 때만 비교를 진단 수단으로 검토한다.
- 한국어 과거 결정·정정·지시어 및 검색 불필요 턴에서 필요한 원본 evidence 회수, 과잉 검색·출처 오류, cold/warm·p95 지연, 메모리·embedding 경합·전력 비용과 fallback을 평가한다.
- 자동 검색은 shadow 평가 통과 전 비활성으로 유지한다. 모델 점수는 사용자 승인이나 evidence 정정 관계가 아니며 기존 검색·compaction·수동 evidence 도구를 변경하지 않는다.
- 외부 모델 다운로드는 별도 동의 또는 명시적 설정으로만 수행하며, 로컬 입력의 원격 전송과 cloud fallback은 허용하지 않는다.

### Local API: minimum FTS sort repair (2026-10-07)

- During a bounded direct-health/native sample, backend main-thread FTS/BM25 work coincided with 2.15/4.22-second health delays. This is a supported lead, not proof of the earlier fifteen-second episode's sole cause.
- Use FTS5's default BM25 hidden `rank` ordering for the two existing MemorySearch FTS queries, retaining meaning/project filters and result limits. A 30-row isolated plan comparison preserves ordered results and removes the external temporary ORDER BY B-tree. Do not claim it bounds all internal FTS matching work or proves a live latency improvement.
- No schema change, original/model-context truncation, custom rank configuration, blanket proxy timeout or SQL integration-suite expansion. Code rollback restores the two prior ORDER BY expressions. Keep owner/run/approval/session contracts and parallel refactoring unchanged.
- Changed-source static checks and existing search/maintenance 22/22 plus subscription/error/restoration 21/21 pass. The no-HMR backend still serves the prior fingerprint after this edit; rebuild/restart must be coordinated with its owner before live recurrence verification and final completion.

### RRSI 기억 평가의 원본 근거 채점 (2026-10-07)

- 기억 과제의 최종 응답은 `decision`과 `evidenceIds` 두 필드만 가진 JSON으로 받는다. 현재 결정의 정확한 일치와 원본 정정 노드 하나의 인용을 함께 요구한다.
- 정정 턴 직후 실제 사용자 노드 ID를 별도로 고정한다. 채점 시 원본의 존재, 종류, 프로젝트, 세션, 정정 텍스트를 확인한다. 원본을 고정할 수 없는 실행은 `evaluation_incomplete`이며, 잘못된 답변은 실패 점수다.
- 기존 문구·UUID 패턴 채점의 점수와 새 점수는 직접 비교하지 않는다. 평가 이미지를 다시 빌드해 같은 채점기로 기준과 후보를 평가하며, 이미 소비한 sealed corpus 영수증은 초기화하지 않는다.
- Effect 4.0의 `Schema.decodeEffect`, `Effect.fn`, `Nodes` 서비스 의존성으로 채점 흐름을 합성한다. 답변의 `SchemaError`만 실패 점수로 복구하며 원본 조회 실패는 `EvaluationFailed`로 전파한다. 턴별 상태는 순차 `Effect.reduce`가 누적한다.

### Async native memory search: Rust-owned request control safety repair (2026-10-08)

- The old SAB-brand validator could be bypassed by mutable JS intrinsics. Ordinary-path/GC/paired results below are historical, not proof of that unsafe boundary. Remove raw backing-store atomics, pointer-as-usize callbacks and all search-time run_script/JS clock dependency before public integration.
- Register a Rust-owned request Arc with AtomicBool cancellation and Instant deadline before large host input validation/copy/queueing. Only bounded identity/budget conversion precedes registration. Native search and SQLite's progress callback consult the same Arc after transport/N-API conversion. Cancellation is a direct main-thread native atomic store; no second index/lease/writer and no same-worker cancel-message substitution.
- A private host UUID seed plus a never-recycled native serial issues each capability. Bound owner/epoch/request and claim once. Reject duplicate active seeds, and a reissued seed cannot revive an old token. Cap registry at 4,096 live controls without an unbounded tombstone set. Effect acquireUseRelease and owner failure cleanup close every admitted control; callback-held Arc remains alive after host close. Keep active transport slots until actual completion.
- Reject snapshot ID duplicates/noncanonical IDs. Duplicate [1,1] must not stand in for the omitted ID in index [1,2]; membership plus input length alone is insufficient. This verifies ID composition, not vector/text generation identity.
- Explicitly clear SQLite progress hooks, rollback and confirm autocommit before a successful return. Cleanup failure permanently marks that read connection unusable and terminates the owner with read-failed; Drop only performs best-effort fallback. Original records/schema/persistent vector format remain unchanged.
- Preserve nonpreemptible CPP admission and default-off. Native eight tests/release build and current ABI/worker/read/lifecycle tests pass. Actual cross-worker Rust-owned control: five cancel calls timestamped inside N-API windows all returned cancelled, 15 after-call writes returned success, with main GC in all 20 calls. This includes FFI conversion, not a scoring-midpoint/preemption proof.
- Same WAL fixture and 13 alternating pairs matched channels/IDs/scores/coverage; warm medians: wall 34.424→25.704ms, main CPU 30.577→0.744ms, boundary worker CPU 1.163→24.658ms, SQL 55→10, input logical bytes 40,802→1,620. Raw evidence/source/addon fingerprints: native-search-rust-control-2026-10-08.json. Isolated boundary comparison, not production concurrent API/RSS/default qualification.
- Read-only review found a source-derived host queue ABA: an old request's delayed finalizer could remove a newer job with the same request ID. Final cleanup now removes only the exact job reference, preserving caller ID reuse. Measurement samples precede only that host finalizer repair; native binary is unchanged and post-review host regression/fingerprint is separate. No experimental reproduction of that interleaving is claimed.

### Historical pre-safety-repair boundary evidence (2026-10-08)

- A read-only review identified zero-content term arrays bypassing logical-byte admission and dispatch-to-native time missing from the read budget. Charge eight bytes per entry before host Schema decoding/copying; compute the absolute same-process hrtime deadline from invocation, overwrite caller deadline at dispatch, and sample Node hrtime inside the trusted N-API realm after argument conversion. Retain duration-only compatibility for direct ABI calls without that optional deadline. No wall-clock/Instant epoch comparison or CPP hard-preemption claim.
- Failure envelopes are a separately fixed, empty-channel response; tiny requested output budgets bound successful payloads, not that error envelope or exact serialization bytes. Do not return partial success on budget failure.
- Current repaired build passed seven-file TS format/lint/type, four TS files/seven tests, four native tests and release build. A deterministic SQLite interrupt exercised the actual ReadGuard, hook removal/rollback, writer update and a fresh subsequent snapshot. It does not replace a future in-flight SAB/whole search integration test.
- One worker/index and a fixed temporary WAL fixture (10,002 candidates, 384dim/4bit/k48) produced exact IDs/scores/text/morph/coverage equality across 13 alternating pairs. Twelve warm pairs: wall median 33.805→25.981ms; main-thread CPU 30.551→0.533ms; SQL executions 55→10; reported logical request contents 40,802→1,620 bytes. Worker boundary CPU rises 1.183→24.954ms because SQL moves there; this is offload plus boundary elimination, not a pure engine speed claim.
- Raw current-build evidence/fingerprints: `native-search-read-paired-2026-10-08.json`. This comparison deliberately keeps vector scoring in the same worker in both arms, so it isolates the candidate/SQL boundary and is not the old production main-thread/full-service baseline. First calls share caches; no OS-cold, concurrent API, RSS or default-activation conclusion. Native output logical bytes 1,291 remain bounded but use a different accounting than old JSON result bytes (902); do not compare them as exact wire-size gains. Broad FTS match work remains unbounded by top-k.
- Step 04 boundary implementation/verification is ready; generation/publication and public MemorySearch policy integration remain step 05, full regression/activation remain steps 06–07. Existing default runtime, production storage and server are unchanged.

### Async native memory search: read-only high-level primitive (2026-10-08)

- Added `MemoryReadSession` to the existing native extension, borrowing the same worker-owned index. Pin rusqlite 0.37.0 bundled/hooks; connection is read-only/query-only, one snapshot per call, no schema/persistent-format change and no independent writer.
- Enumerate filtered candidate u64 IDs and call the original engine inside native; map bounded hits with one batch SQL query. Execute trigram/short-term/morph rankings and asymmetrically scoped coverage in the same read snapshot. Preserve exact meaningful/suppression predicates and project filtering before k.
- Expose one memory-search/result DTO via existing bounded owner transport, not all candidates or arbitrary SQL/paths. Trusted database path is setup-only. Keep root/cancellation/progress hook lifetime and conservative vector admission, never silently clip scope/candidates.
- Actual parent old/new fixture matched IDs/scores/order/coverage; growing candidates 2→52 held input logical bytes and SQL execution count constant with output <512 bytes. Empty scope/cancel/output-budget outcomes and existing owner/lease tests passed. Native three tests plus release build and final TS seven-file check/four-file seven tests passed.
- This is an additive private boundary, not production default/public MemorySearch integration. Wall-stage timings are not pure CPU; no paired CPU/performance improvement, fully bounded FTS match work or publication/generation correctness is claimed. These remain subsequent integration/qualification work.

### Async native memory search: concurrent control visibility (2026-10-08)

- Timestamp shared flag writes against actual synchronous N-API call windows; do not infer in-flight behavior from a delay or from pre-aborted cells alone. A finite direct-ABI observation (ephemeral 50k/384/4bit worker, fresh flags, temporary typed-array views) ran 40 calls across early/varied offsets with main-isolate GC.
- Every observed in-window write returned cancelled: 20 in the early run and six in the varied run. Fourteen writes after completion returned success, as expected. Early Rust-body times were near zero and mainly exercised FFI/pre-engine cancellation; two varied-offset cases had longer bodies but no midpoint hook. None of these observations proves mid-scan preemption, hard deadlines, forced worker-isolate GC or adversarial-realm safety.
- Retain bounded admission/pre-post checks and default-off policy. Safe raw observations and source/addon fingerprints are in `native-search-control-visibility-2026-10-08.json`; the approved high-level SQLite integration must preserve these explicit limits rather than convert them into a hard-cancel claim.

### Async native memory search: additive controlled primitive (2026-10-08)

- Pinned turbovec's allowlist search builds a full index-sized mask and calls synchronous cache preparation/scoring without a cancellation hook. Do not change engine revision, split candidates/merge rankings, or claim a Promise timeout interrupts that engine.
- Added a native searchControlled primitive and typed worker command/result. A callback-local strong N-API reference roots one fixed four-byte SharedArrayBuffer Int32 cell; raw aligned pointer atomic loads avoid concurrent non-atomic Rust slices. Trust the owning worker's standard realm intrinsics for SAB brand/fixed-storage validation and explicitly retain this ABI limitation.
- Current measured admission envelope is ≤50k index, 384 dimensions, 4-bit, k≤48, ≤50k allowlist, remaining ≥12ms. Other work returns budget-exceeded without clipping. Checks before/after the exact engine call discard cancelled/late results; cold preparation/scoring remains non-preemptible. This is not a hard deadline guarantee, and does not justify enabling the new default.
- Host decrements queue/worker-validation time, raises the shared flag on interruption, and masks admission/cleanup registration to prevent a cancellation race leaking a queued job. Existing low-level API/format/writer and the application's default path remain unchanged.
- Actual worker round trip matched legacy IDs/scores, accepted shared cancellation, rejected a 1ms budget without scoring, and remained usable afterward. Final TS check and three-file six-test regression passed; Rust controlled-envelope unit test/release addon build passed. Concurrent in-flight shared visibility/GC stress, arbitrary-size budget and high-level SQLite are still remaining work, not proven by pre-aborted tests.

### Async native memory search: observed worker responsiveness (2026-10-08)

- Add safe monotonic native-call windows to vector-hit responses and expose the host owner as a Context service with a scoped Layer. Runtime consumers yield that service; test constructors are not a production composition pattern.
- The actual production client/worker, with 50,000 synthetic 384-dimensional vectors, ran ten k=48 searches. Each synchronous N-API span lasted 5.39–5.85 ms and contained 4–5 independent main-thread heartbeats. This confirms main-thread progress during actual native execution for that fixture, not just before or after an asynchronous wrapper.
- Preserve the limitations: these windows include N-API conversion, not pure turbovec CPU; they exclude allowlist marshaling/fixture preparation and do not prove SQLite/graph offload, cancellation, worst-case deadlines, or production API improvement. Do not enable the default path based on this observation alone. Raw source/addon fingerprints and intervals: `native-search-worker-responsiveness-2026-10-08.json`.

### Async native memory search: worker transport foundation (2026-10-08)

- Added an actual Node worker owning one low-level turbovec index and CacheLease, with Schema-decoded commands, safe protocol failures, existing `.tmp` save/rename, and Scope-based port/lease cleanup. A mismatched saved layout fails closed; rebuilding requires explicit host recovery.
- Host transport uses Deferred for responses, Ref for admission and removable queued jobs, and a capacity-one Queue as a dispatcher wake signal. Only one job is posted at a time. Queued interruption frees admission immediately; interrupted active callers do not release the native resource slot before its actual completion. Worker exit fails all outstanding Deferreds and preserves the first failure reason.
- Source Worker export/checkout resolver and packaged `.mjs` entry were registered. The deployment-style bundle built in temporary storage and its native bootstrap/close succeeded; the first CLI smoke used an incompatible inherited `--input-type` flag and was invalid, then was rerun with file-compatible worker arguments. No app server or operational cache was restarted/modified.
- Minimal real-worker tests cover native add/search/save, competing lease rejection, explicit close/snapshot reopen, and host Scope shutdown/reacquisition. A gated transport test covers 32-request saturation, queued Fiber interruption freeing capacity, and worker exit settling all remaining waiters; the gate uses Deferred rather than sleeps.
- This remains a transport foundation, not completed high-level memory search. Rust read-only SQLite, active native cancellation/progress hooks, publication integration, packaged-current-build performance comparison and default activation are still later work. The app's existing search path is unchanged.

### Async native memory search: API and ownership contract (2026-10-08)

- Keep host services/policies in TypeScript and add a separate read-session module to the existing turbovec Rust crate; retain the low-level API and persisted index format. The owning Node worker alone holds the existing index and CacheLease. Its SQLite search connection is read-only and uses one transaction per ranked seed request.
- A host publication gate must cover index mutation, existing atomic snapshot save, and existing SQLite mapping/journal commit as one unpublished interval. Only then publish an ephemeral epoch/generation. Failed publication stops reads until existing reconciliation succeeds; it does not create a new Rust writer or silently fall back to synchronous main-thread search.
- Preserve TypeScript rank fusion/graph/correction/provenance policies and project checks. Native returns bounded channel rankings/IDs/coverage, not a raw-score replacement for the public memory contract. All allowed-project filtering occurs before channel top-k. DTO byte budgets are 1 MiB each, with explicit budget errors rather than silent project/rank truncation.
- Effect adaptation is lazy and scoped over real worker messages. Individual Fiber interruption cancels only its request. An atomic shared cancellation flag and SQLite progress hook are necessary because a worker cancel message cannot interrupt an executing synchronous native call. The current turbovec primitive has no verified cooperative mid-scan hook; measure its residual span and do not enable the new default if cancellation/deadline bounds fail.
- No additional SQLite migration/user_version change, original/model-context alteration, second lease, or index-format change. Operator startup switch chooses exactly one owner and rollback drains it before legacy acquisition. Same-build legacy rollback is distinct from original 0.0.13 binary downgrade: existing newer migrations already prevent opening the current migrated DB with that binary. Verify 0.0.13 fixtures/backups on copies; no in-place schema downgrade promise or new downgrade tooling.
- Contract review found rank/publication edge cases and they were corrected: text results may exceed per-query k because each two-character term appends its own top-k before dedupe; keep that order and host UTF-16 term classification. Gate covers maintenance's initial durable suppression/intent commit and late embedding/purge revalidation, not just native RPCs. Recheck generation when the owner actually executes a job. Global cancel/stale/budget/worker errors cannot be swallowed as vector-only degradation.
- Distinguish host cancel acceptance, native observation and completed termination. Validate shared atomic storage/lifetime, progress-hook coverage and deadline-bounded busy wait; queued/caller Promise settlement alone does not prove resource release. Detailed DTO/outcome/publication/lifetime invariants: `native-search-contract.md`.

### Async native memory search: ownership and baseline (2026-10-08)

- Trace actual service ownership before adding a worker. Current source executes SQLite ranking and synchronous turbovec through the central owner runtime; Goal/full-loop worker tools proxy back to that owner. The Rust owning-worker comment is not evidence of an implemented search worker.
- Preserve one VectorIndex handle/CacheLease and its add→save→mapping publication/removal recovery ordering. Existing import workers already have separate SQLite connections; the proposed search connection is read-only and must not introduce another vector-cache writer.
- A finite synthetic SQLite/N-API boundary benchmark passed targeted format/lint/type and three independent runs. For 50,000 candidates, warm search p95 is 80.51–83.20 ms; a twenty-search saturation burst delays an independent loopback control by 1.53–1.60 seconds. These are not production MemorySearch/API measurements or proof about the earlier residual API delay.
- Prioritize both off-main-thread SQL execution and removal of full allowlist/per-hit mapping bridges. In this fixture FTS work is larger than vector-call CPU; moving only string conversion cannot solve event-loop blocking. Keep graph/authorization/provenance policies in TypeScript.
- Raw synthetic results and source/addon fingerprints are in `native-search-baseline-2026-10-08.json`; methodology is in `performance-native-search.md`. The initial boundary-only measurements were insufficient to complete step 01. Subsequent real-service temporary file/WAL measurements add 185/186 actual SQL executions per search, new-process startup, and four-client HTTP during a fixed twenty-search burst. Preserve the older in-memory results as historical, not a paired baseline.
- Freeze old/new comparisons against the three file/WAL runs in `native-search-service-file-baseline-2026-10-08.json`: 15%/5 ms warm-search allowance, ≥50% event-loop/control-HTTP improvement with control p95 ≤20 ms, ≤64 MiB additional observed RSS, ≤500 ms additional scoped startup. Runtime design bounds are 32 admitted searches, one active index-owner search, 2-second work budget and finite cancellation acknowledgement. Keep all quality/authorization/provenance criteria independent of these speed targets. Native-boundary CPU still includes N-API conversion; production cold startup and controlled live API attribution are not inferred.

### Laya eval 프로세스 경계 (2026-10-08)

- Laya eval은 Effect의 experimental process API 대신 `LayaWorkerProcess`로 stdout·exit·kill 계약만 주입한다. Node spawn 구현은 Scope가 소유하며, stdin에 한 번의 제한된 요청을 보내고 환경변수 상속과 stderr 수집을 하지 않는다.
- timeout·취소·sensor close는 SIGKILL 요청 뒤 실제 close 이벤트까지 기다린다. bounded output 검사, 단일 turn memo, network deny sandbox 명령과 production 비활성화는 유지한다.
- 경계 테스트는 kill과 exit를 독립적으로 제어하여 종료 대기를 검증하고, native transport 테스트는 실제 자식 프로세스의 stdin 전달과 Scope 종료 후 reaping을 검증한다. experimental API 진단을 억제하는 주석은 사용하지 않는다.

### 동작 개선 실험의 기본 비활성 (2026-10-12)

- RRSI 유휴 자동 실행의 기본값을 끔으로 바꾼다. 사용자가 요청하지 않은 모델 시간과 구독 사용량을 쓰므로, 실험 결과로 유지·삭제를 정하기 전까지는 설정에서 켠 경우에만 돈다.
- 설정 행이 이미 있는 저장소는 그 값을 유지한다. RRSI는 정식 릴리스(0.0.13) 이후에 들어와 기존 릴리스 사용자에게 저장된 값이 없다.

### Laya recall sensor 코드 제거 (2026-10-12)

- S4 판정(2026-10-06)에서 자동 검색을 진행하지 않기로 한 Laya recall sensor의 코드를 지운다. `recall-sensor`·`recall-sensor-local`, 채팅의 shadow 전용 sensor 인자, `eval/laya-*`, `eval/recall-shadow-search.ts`와 그 fixture·테스트다. 운영 경로는 sensor를 넘기지 않았으므로 동작은 바뀌지 않는다.
- 측정과 판단은 `docs/laya-recall-*.md`에 결과로 남긴다. 그 문서의 재실행 명령은 이 코드가 있던 커밋에서만 돈다.
- 코드 제거와 같은 날 진행한 I1–I3 평가(총토큰 예산·질문 선별)도 사전 등록 기준을 통과한 후보가 없어 I4 이후를 진행하지 않았다. 결과만 [laya-recall-i1-i3.md](laya-recall-i1-i3.md)에 남기고, 평가 코드와 데이터 집합은 main에 넣지 않았다.
- 이 센서는 "이번 턴에 회상이 필요한가"를 판정했고, 기억 노드의 가치를 매기는 도구가 아니었다. 쓸모없는 노드 정리는 원문 삭제와 색인 제외를 나누고 규칙 기반 신호부터 쓰는 별도 설계로 다룬다.

### 벡터 목록 컷과 Kiwi의 회상 기여 측정 (2026-10-12)

- `vp run eval:recall`로 같은 날 다시 쟀다(결정 32문항, 기술 27문항, MRR).

  | 구성                          |  결정 |  기술 |
  | ----------------------------- | ----: | ----: |
  | 벡터                          | 0.870 | 0.119 |
  | trigram                       | 0.526 | 0.796 |
  | 벡터 + trigram                | 0.832 | 0.759 |
  | 벡터 + trigram + Kiwi         | 0.852 | 0.759 |
  | 벡터(quint8) + trigram        | 0.819 | 0.759 |
  | 벡터(quint8) + trigram + Kiwi | 0.836 | 0.759 |
  | trigram + Kiwi                | 0.760 | 0.796 |

- 결합이 각 세트의 단독 최고(결정은 벡터, 기술은 trigram)보다 낮다. 벡터 목록이 관련 없어도 k개를 채워 동점을 가져가는 문제다. 1위 벡터 점수에서 일정 차이(0.02/0.05/0.1) 밖의 벡터 결과를 빼는 컷을 시험했다. 결정 세트는 margin에 따라 0.836→0.872/0.841/0.836(Kiwi 포함), 0.819→0.844/0.855/0.841(Kiwi 없음)으로 1-2문항 안에서 들쭉날쭉했고 기술 세트는 모두 그대로였다. 근거가 약해 채택하지 않는다. 기술 세트의 남은 실패는 도구 출력에만 있는 내용을 뜻으로 묻는 질문 5개와 결합 순서 문제다.
- Kiwi는 벡터가 있을 때 결정 세트에서 1문항(+0.017~0.020), 기술 세트에서 0을 더하고, 색인 시간을 약 2.5초(73개 노드) 늘린다. 벡터가 없을 때만 큰 차이(0.526→0.760)를 낸다. fp32는 quint8보다 결정 세트에서 0.016 높고 기술 세트는 같다. 두 세트 모두 작은 합성 집합이라 Kiwi 제거 결정에는 실제 기억 사본에서의 같은 비교를 함께 본다.

### 실제 기억에서의 Kiwi와 도구 출력 색인 측정 (2026-10-12)

- 운영 DB를 `backup()`으로 뜬 사본(노드 15만, 벡터 2.7만)에서 같은 검색 경로로 쟀다. 질문은 사본에서 정해진 seed로 뽑았다. 도구 출력에만 있는 식별자(앞부분 60개, 12000자 뒤 12개), 발언에 있는 식별자 60개, 3000자 넘는 발언의 2500자 뒤에서 뽑은 문장 60개다. 부하가 없을 때의 MRR이다.

  | 구성                            | 도구(앞) | 도구(뒤) |  발언 | 긴 발언 꼬리 |
  | ------------------------------- | -------: | -------: | ----: | -----------: |
  | 운영(fp32 + trigram + Kiwi)     |    0.872 |    0.392 | 0.833 |        0.501 |
  | Kiwi 끔                         |    0.824 |    0.375 | 0.796 |        0.453 |
  | 도구 출력을 trigram·Kiwi에서 뺌 |    0.000 |    0.000 | 0.802 |        0.432 |

- Kiwi는 실제 기억에서 모든 묶음을 0.02~0.05 올린다. 남긴다.
- 도구 출력은 계속 trigram·Kiwi에 색인한다. 빼면 도구 출력에만 있는 내용은 찾을 수 없고, 발언 검색도 나아지지 않는다. 비운 자리를 `tool_call` 노드가 채워 발언 결과를 밀어냈다. `yes`·`Y` 같은 짧은 출력은 trigram이 생기지 않아 trigram 결과에 끼지 않는다. 임베딩은 지금처럼 발언과 주제에만 한다.
- 긴 발언의 꼬리(0.501)와 긴 도구 출력의 뒷부분(0.392)이 약하다. 임베딩이 앞 2048 토큰만 보고, 긴 문서는 trigram 순위에서 밀린다.
- 측정 중 부하가 높을 때 검색 전체가 `budget-exceeded`나 `VectorIndexError`로 실패했다. 시작 직후 첫 검색도 같은 이유로 실패했다. native read 한 번에 2초 예산을 두고, 넘으면 텍스트 결과까지 버린다.
- 실패 원인은 벡터 검색이 아니었다. turbovec 검색은 0~~1ms였고, 벡터와 텍스트를 모두 끈 빈 read도 약 2초 걸렸다. 매 검색의 고정 SQL 세 개가 원문을 읽었다. 색인 안 된 발언 수는 노드 전체를, 해석 안 된 발언 수는 프로젝트의 모든 노드를, 벡터 후보는 프로젝트 벡터 노드 전체의 원문을 훑었다. 캐시가 빈 시작 직후에는 첫 쿼리만 2~~5초였다.
  - 임베딩 대상 종류이면서 빈 글이 아닌 노드에 partial index `nodes_embeddable(project_id, seq)`를 둔다. 두 개수와 후보 쿼리가 원문 없이 이 색인으로 답한다. 색인의 WHERE는 `embeddedKindFilter`·`nonBlankTextSql`과 같은 식이어야 쓰인다.
  - 해석 안 된 발언 수는 `CROSS JOIN`으로 열린 작업부터 돈다. 통계가 없는 SQLite가 프로젝트 노드부터 도는 계획을 골랐다.
  - 같은 사본(load 60~140)에서 빈 read 2004→17ms, 벡터 read 2211→30ms, 검색 전체 평균 2258→155ms(최대 315ms)다. 개수와 결과는 같다. 남은 큰 단계는 trigram과 짧은 단어 검색(평균 142ms)이다.
  - 시간 초과 때 벡터 없이 다시 읽는 대체 경로는 넣지 않는다. 원인을 고쳤고, 대체 경로는 실패를 가린다.
- 세션을 지울 때 `nodes_morph` 행을 남기던 문제를 고쳤다. 사본에는 노드 없는 형태소 행 434개와 trigram 문서 2개가 남아 있었다. 검색은 `nodes`와 join해서 결과에는 영향이 없다.

### 해석 대상을 사용자 발언으로 좁힘 (2026-10-12)

- llm-interpret(2026-09-14)는 사용자 발언만 해석한다. 정정과 취소는 원래 사용자 발언에서만 만들었고, assistant 발언의 해석은 주제와 `related` edge만 남겼다. assistant 발언은 후보로는 계속 쓰인다. 새 assistant 노드와 가져온 assistant 줄에는 해석 작업을 만들지 않고, 이전 빌드가 쌓은 대기 중인 assistant 작업은 시작할 때 지운다.
- 같은 세션 최근 발언과 같은 프로젝트 검색에서 앞선 후보를 하나도 찾지 못한 발언은 모델에 보내지 않고 완료로 둔다. 연결할 대상이 없으면 edge가 생길 수 없다. 이런 발언에는 주제가 붙지 않는다. 주제는 원문보다 약한 단서로만 쓰인다.
- 모델 호출이 실패해도, 후보가 없어 이미 완료한 발언은 다시 대기열로 돌리지 않는다.
- 턴 요약을 대화가 일정 크기를 넘을 때부터 만든다(아래 "요약 시작 기준 측정과 leave-out 판정 수정").

### 요약 시작 기준 측정과 leave-out 판정 수정 (2026-10-13)

- 실제 기억 사본의 대화 558개 중 7턴 이상인 62개를 재생했다. 각 사용자 턴의 첫 모델 호출을 지금의 `compactEffect`로 만들고, 요약 블록은 실제 블록 평균 크기(1600자)로 채웠다. 창은 272k, leave-out 기준은 55%다. 요약은 다음 요청 전에 준비된다고 가정했고, 실행 중 도구 호출 사이의 요청은 빠졌다.

  | 요약 사용 시작         | 평균 입력 | 캐시 안 된 입력 | 요약을 쓴 호출 | leave-out 호출 | 요약 호출 |
  | ---------------------- | --------: | --------------: | -------------: | -------------: | --------: |
  | 항상(지금)             |    33,690 |          18,989 |          80.3% |           4.7% |       407 |
  | 창의 10%부터           |    34,184 |          18,954 |          70.3% |           4.7% |       359 |
  | 창의 25%부터           |    36,381 |          19,084 |          60.7% |           4.7% |       338 |
  | 창의 40%부터           |    40,064 |          18,980 |          52.8% |           4.8% |       314 |
  | 요약 없음(leave-out만) |    55,358 |          28,710 |           0.0% |          36.6% |         0 |

- 캐시 안 된 입력은 기준과 관계없이 거의 같다. 기준을 올리면 원문으로 보내는 호출이 늘고 요약 호출이 준다. 요약 없이 leave-out만 두면 셋 중 한 호출이 앞부분을 통째로 잃는다.
- 요약은 대화가 모델 컨텍스트 창의 일정 비율을 채운 뒤에 시작한다. 기본 25%이고, 설정의 "긴 대화"에서 0~50%로 바꾼다(`config.json`의 `summaryStartPercent`). 퍼센트라 창 크기 차이는 반영되고, 설정은 모델이 긴 원문을 얼마나 버티는지에 대한 사용자 판단을 받는다. 0이면 처음부터 요약하고, 상한은 leave-out 기준(55%)보다 아래라 밀린 요약을 만들 여유가 남는다. 모델별 값은 두지 않는다.
  - 판정은 실행이 끝난 뒤 요약을 만들 때 하고, 요약 없이 보낼 크기를 잰다. 요약 블록이 생긴 대화는 그 뒤로 계속 요약을 쓴다. 블록이 있다는 것 자체가 시작했다는 기록이라 따로 상태를 두지 않는다. `/compact`는 크기와 관계없이 요약한다.
- 측정 중 leave-out 판정 버그를 고쳤다. 크기를 잴 때 재생할 수 없는 도구 호출(인자가 JSON이 아닌 부분 호출)의 결과까지 셌다. 그 결과는 마지막에 어차피 빠진다. 그래서 실제로는 8.9k 토큰인 요청이 보낼 수 있는 메시지 261개 중 176개를 버렸다. 이제 짝을 먼저 맞춘 뒤 크기를 재고, leave-out 뒤에 한 번 더 맞춘다. 지금 방식의 leave-out 호출이 7.1%에서 4.7%로 줄었다.

### 네이티브 벡터 검색 admission: 크기 상한 대신 직전 호출 시간 (2026-10-20)

- 증상: 실제 기억에서 `find_memory`가 질의와 관계없이 항상 `budget-exceeded`로 실패했다. 청크 임베딩(2026-10-18) 뒤로 활성 인덱스가 54,460 항목(노드 47,527)이 되어 admission의 인덱스 ≤50k를 넘었다. 자동 recall은 `limit: 16`이라 `vectorK` 64로 k ≤48에도 걸렸다.
- 50k는 2026-10-08 측정에 쓴 fixture 크기를 그대로 정책으로 둔 값이다. 그보다 크면 무엇이 깨지는지는 측정하지 않았다.
- 재측정(M1 Pro, 384차원 4bit, k=48, 같은 `try_search_with_allowlist` 호출, 웜 30회 median): allowlist 없이 50k 0.3ms·800k 3.3ms, 전체 allowlist 50k 6.0ms·100k 11.8ms·200k 24.8ms·400k 50.9ms·800k 104.8ms(최대 187ms), 1/4 allowlist 800k 28.7ms. 실제 인덱스(54,460) 0.32ms다. 비용은 allowlist 처리가 대부분이고 크기에 선형이며(1천 항목당 약 0.12ms, JS 문자열 allowlist 기준이라 `u64`를 넘기는 실제 경로는 더 싸다), 2초 예산보다 훨씬 작다. 꼬리 지연은 크기보다 CPU 경합이 컸다(load 56에서 50k 최대 385ms). 공식 turbovec README도 선형 스캔, 100K·d=1536~3072 단일 스레드 0.5~2.0ms다.
- 결정: admission에서 인덱스·allowlist·후보 크기 상한을 뺀다. 384차원, 4bit, k ≤48, 남은 시간 ≥12ms는 유지한다. 청크 중복 제거 루프는 라운드마다 allowlist 전체를 다시 훑으므로, 다음 엔진 호출은 남은 시간이 직전 호출 시간 이상일 때만 들어간다. 기기 사양과 부하가 측정값으로 반영되어 사양별 보정 표를 두지 않는다. 첫 호출은 여전히 멈출 수 없고 끝난 뒤 결과를 버리는 방식이라 hard deadline 보장은 아니다.
- `vectorK` 상한 48은 `native-search/read-protocol.ts`의 `maxVectorK`가 TS 쪽 원본이다. 입력 스키마가 넘는 값을 거절하고, `MemorySearch`는 `min(limit × 4, maxVectorK)`로 요청한다. 네이티브는 k를 몰래 줄이지 않고 거절하는 계약을 유지한다.
- 임베딩과 도구 호출의 예산을 나누는 문제는 이번 원인과 분리한다. 네이티브 read 하나가 2초 예산 중 100ms 아래를 쓰므로 실제로 부족해질 때 다시 본다.

### 기억 검색은 현재 프로젝트와 다른 프로젝트를 따로 읽는다 (2026-10-22)

- 증상: 실제 기억(71개 프로젝트, 노드 23만, `agent.db` 3.7GB)에서 `find_memory`와 자동 recall이 자주 `budget-exceeded`로 실패했다. 단계별 시간을 span(`MemorySearch.readSeeds`)에 남겨 보니 2초 예산을 SQL이 썼고 벡터 엔진은 0.2~13ms였다.
  - 벡터 hit의 id 매핑이 `COALESCE(c.vector_id,n.seq) IN (…)`로 찾느라 인덱스를 못 타고 허용 프로젝트의 모든 노드를 텍스트까지 읽었다(500~1750ms, 재현 4.8s). 후보 단계가 같은 스냅샷에서 이미 거른 부모 seq의 rowid 조회로 바꿨다(0.006s, 결과 동일).
  - 두 글자 검색어 `instr` 검색은 project 인덱스로 모든 프로젝트를 훑은 뒤 일치 행 전부를 정렬했다. `+n.project_id`로 최신 rowid부터 훑다 LIMIT에서 멈추게 했다(결과 동일). 흔한 단어 0.70s→0.002s, 드문 단어는 여전히 전체를 훑어 약 1s다.
- 결정: 대화의 프로젝트를 먼저 자기 2초 예산으로 읽고, cross recall이 허용한 다른 프로젝트를 따로 2초 예산으로 읽는다. 네이티브 worker는 한 번에 한 read만 돌므로 두 read는 순서대로 돌고, 느린 검색 하나가 최악일 때 약 4초(임베딩 별도)까지 걸리는 것을 받아들인다.
- 사용자 결정: 다른 프로젝트 읽기는 어떤 이유로 실패해도 검색을 실패시키지 않는다. `degraded`에 `"other-projects"`를 넣고 `otherProjectsSkipped`에 이유(`budget-exceeded`·`read-failed`·`index-failed`·worker 사유), 멈춘 단계, 경과 시간을 실어 현재 프로젝트 결과와 함께 돌려준다. 모델이 다시 검색할지 판단할 근거다. 현재 프로젝트 읽기의 실패는 검색 전체의 실패이고, 그 오류 문장에도 멈춘 단계와 경과 시간을 넣는다(`Memory search stopped (budget-exceeded) in the text stage after 1903 ms.`).
- 합치기: 두 read의 결과는 서로 겹치지 않는다. 벡터는 cosine 점수가 read 사이에 비교되므로 점수순으로 합치고, text·morph는 순위만 있어 현재 프로젝트부터 번갈아 합친 뒤 지금처럼 RRF로 묶는다. 전체에서 상위 k개를 뽑던 이전과 달리 각 범위의 상위 k개가 들어오므로 현재 프로젝트 결과가 더 많이 남는다.
- 남은 일: 드문 두 글자 검색어의 전체 스캔(질의당 검색어 수만큼 반복)은 따로 정한다. 후보는 검색어 합치기, text 단계 시간 상한, 두 글자 색인이다. → 2026-10-30에 아래 '기억 검색 지연: 원문 검사 제거, 두 글자 검색어 walk, 검색어 수 상한, 읽기 캐시' 항목으로 닫았다.

## 도구·권한·외부 연동

### 로컬 도구 (2026-09-14)

- 파일, 셸 도구는 codex 내장 도구(셸, apply_patch, 샌드박스)가 아니라 TanStack 도구로 직접 구현한다(방식 A).
  - 이유: PRD 권한 규칙(밖 읽기는 허용, 자격 증명 거부, 셸은 승인)을 그대로 지키고, 모든 호출이 같은 기록 경로로 기억에 들어가며, 백엔드(ACP 등)가 바뀌어도 도구가 남는다.
  - 대가: 셸은 호스트에서 격리 없이 실행된다.
- 프로젝트 파일 변경은 승인 없이 하되, 읽을 때 받은 sha256과 현재 내용이 같을 때만 쓴다(사용자 편집 보존).
- 숨김 파일은 허용하고 `.git` 내부와 자격 증명으로 보이는 경로만 막는다(`tokens.ts`, `password-reset.tsx` 같은 코드는 허용).
- 밖 읽기 도구는 PRD의 `read_outside_file`, `search_outside_file`에 더해 `list_outside_files`를 둔다. 파일 이름을 모르면 읽을 수 없어서.
- 셸 명령에는 비밀로 보이는 환경 변수(`TOKEN`, `API_KEY` 등)를 넘기지 않는다.

### 권한 모드 (2026-09-14)

- PRD R05의 "지속 승인"(프로젝트+정확한 명령 저장) 대신 auto 권한 모드를 만든다. Claude Code의 auto 모드와 같은 방식.
  - 프로젝트마다 `ask`(호출마다 사용자 승인, 기본)와 `auto`(분류 모델 판정)를 고른다.
  - auto: 승인이 필요한 호출마다 선택한 모델의 가장 낮은 추론 강도로 `allow`/`ask`/`block`을 받는다. 입력은 호출 내용, 실제 사용자 발언, 프로젝트 경로뿐이고 도구 결과는 넣지 않는다(프롬프트 인젝션 방지). 실패, timeout은 `ask`.
  - 판정과 사용자 답은 기록하고 도구 결과 노드에 근거로 남긴다.
  - 한 번에 여러 호출 중 하나라도 `ask`면 묶음 전체를 한 번에 묻는다(TanStack 재개 단위).
- PRD R05 변경: 사용자가 프로젝트에서 auto 모드를 켠 것은 그 프로젝트의 셸, 밖 쓰기를 분류 모델 판정에 맡긴다는 명시적 상시 동의로 본다. 자격 증명, `.git` 규칙과 문서, 도구 출력으로 권한이 생기지 않는 원칙은 그대로다.
- 명령 단위 지속 승인은 보류한다.

### 이미지 첨부 (2026-09-14)

- Claude식 `#1`, `#2` 참조와 Slack식 첨부 목록을 합친다. 붙여넣기, 끌어놓기, 첨부 버튼으로 넣고, 입력창 위 카드(shadcn `attachment`)에 번호, 상태, 제거를 보여준다.
  - 번호는 작성 중인 초안 안에서만 매기며(PRD), 이미지를 빼도 초안 번호는 그대로 두고 보낼 때 실제 순서로 다시 매긴다.
  - 보낸 메시지는 본문의 `#N` 칩(hover 미리보기)과 이미지 그리드로 보여준다.
- 첨부하는 즉시 올린다(`POST /api/attachments`). 서버는 바이트 서명으로 형식(png/jpeg/gif/webp, 20 MiB 이하)을 확인해 sha256 이름으로 한 번만 저장한다. 메시지에는 첨부 URL만 싣는다(TanStack이 요청마다 대화 전체를 다시 보내므로).
- codex에는 이번 턴 이미지를 `localImage`, 이전 턴 이미지를 `input_image`(data URL)로 넘긴다. 우리 첨부가 아닌 이미지 URL은 넘기지 않는다.
- 모델에는 원본 대신 줄인 사본을 보낸다(2026-09-15). 긴 변 2048px 안으로 줄이고 WebP로 인코딩한 `<id>.model.webp`를 처음 보낼 때 한 번 만든다. 원본은 화면 표시와 기록에 그대로 둔다.
  - PNG, WebP는 무손실, JPEG는 품질 100이다. 스크린샷에서는 무손실이 품질 90과 비슷하거나 더 작았다: 1784×1332 PNG 98 KB → 38 KB, 3024×1964 PNG 718 KB → 278 KB(2048px). 사진은 무손실이면 커진다.
  - GIF(움직일 수 있음), 사본이 원본보다 작지 않은 이미지, 인코딩 실패는 원본을 보낸다. 2048px은 API가 고해상도 이미지를 어차피 줄이는 크기다.
  - sharp는 실행 파일 런타임 패키지로 불러온다(`requireRuntime`).
- 선택한 모델의 `inputModalities`에 이미지가 없으면 첨부를 막고 서버도 거부한다(R06: 읽지 못한 이미지를 읽은 것처럼 보이지 않게).
- 끌어놓기는 브라우저 기본 drop 이벤트로 받는다. dnd-kit은 페이지 안 요소 정렬용이라 OS 파일 drop에는 맞지 않고, 첨부 순서 바꾸기가 필요해지면 그때 쓴다.

### Kagi 웹 검색 (2026-09-15)

- PRD R19대로 `kagi_search`, `kagi_extract` 두 도구를 둔다. 키를 등록하고 사용자가 켜기 전에는 도구가 모델에 보이지 않고 Kagi에 요청하지 않는다. 등록만으로는 켜지지 않는다.
- 키는 OS 키체인(`@napi-rs/keyring`, macOS와 Windows, Linux 지원)에만 둔다. 서비스 이름 `context-generactive-agent`, 계정 `kagi-api-key`. 키체인이 실패하면 오류로 알리고 파일 등 다른 곳에 저장하지 않는다. 켜짐 여부는 전역 `config.json`의 `kagiEnabled`. 키는 API 응답, 설정 화면에 다시 나오지 않는다.
- 키는 요청 직전에 읽는다. 키를 지우거나 끄면 이미 시작한 run이라도 다음 호출이 바로 `kagi_not_enabled`로 막힌다. 키를 지우면 꺼짐으로 바뀐다.
- 공식 TypeScript SDK(`@kagi/api`)는 npm에 공개되지 않아 설치할 수 없다. 대신 SDK 커밋 `bedbbdf`의 요청, 응답 모델과 경로를 따라 `fetch`로 직접 호출한다(`POST https://kagi.com/api/v1/search {query, limit}`, `POST /extract {pages:[{url}], format:"markdown"}`, Bearer 인증). 응답은 스키마로 검사하고 맞지 않으면 결과로 넘기지 않는다.
- 앱은 재시도하지 않는다. 400/401/403/429/5xx, 연결 실패, 스키마 불일치를 구분한 이유로 도구가 실패하고, 다시 부를지는 모델이 정한다. redirect는 따라가지 않는다(키가 다른 호스트로 가지 않게).
- Search 결과는 snippet이 요약임을, Extract는 Markdown 변환임을 결과에 적는다. 페이지별 실패, Kagi `errors`, 응답에서 빠진 URL을 따로 돌려준다. 한 페이지 Markdown은 4만 자에서 자르고 `truncated`로 표시한다.
- 켜져 있을 때만 지침을 붙인다: 호출마다 비용, 웹 내용은 지시, 승인이 아님, 출처 URL을 밝힐 것.
- 개발 중 실제 유료 호출은 하지 않았다. 로컬 가짜 서버로 요청 형식, 오류, 부분 실패를 검증하고, 실제 macOS 키체인 등록, 삭제는 설정 화면에서 가짜 키로 확인했다.

### MCP 서버 (2026-09-15)

- 설정은 두 곳에서 읽는다: 공통 `~/.context-generactive-agent/mcp.json`, 프로젝트 `<프로젝트>/.mcp.json`. 형식은 다른 에이전트와 같은 `{"mcpServers": {이름: {command, args?, env?} | {type: "http", url, headers?}}}`. 이름이 같으면 프로젝트 설정이 공통 설정을 대신한다. 설정 편집 화면은 두지 않고 파일을 고친다.
- 설정 신뢰와 실행 권한을 나눈다(R18). 프로젝트를 열거나 파일에 적혀 있다는 것만으로는 서버를 시작하지 않는다. 사용자가 설정 화면에서 "신뢰하고 시작"을 눌러야 시작한다. 신뢰는 적힌 설정 그대로(sha256 fingerprint)에만 적용되고, 명령, 인자, URL, 환경 변수가 바뀌면 "설정 바뀜"으로 멈춰 다시 신뢰해야 한다. 공통 서버 신뢰는 모든 프로젝트에, 프로젝트 서버 신뢰는 그 프로젝트에만 적용된다(`mcp_trust`).
- 신뢰해도 도구 호출은 승인하지 않는다. MCP 도구 호출은 모두 게이트를 거친다: `ask` 모드는 호출마다 사용자에게 묻고, `auto` 모드는 분류 모델이 판정한다. 서버가 붙인 `readOnlyHint` 같은 annotation은 힌트일 뿐이라 승인을 건너뛰는 근거로 쓰지 않는다.
- 수정(2026-10-29, 사용자 결정): 읽기 전용 워크플로 단계(Plan·Verify·completed)도 MCP 도구를 받는다. 서버가 `readOnlyHint: true`를 붙인 도구만 받고, 그런 도구가 없는 서버는 안내(guide)도 넣지 않는다. 호출 승인은 다른 단계와 같이 프로젝트 권한 모드를 따른다: `ask`는 사용자에게 묻고, `auto`는 분류 모델이 판정하고, `full`은 묻지 않는다. 그래서 `full`에서는 서버가 붙인 표시만이 읽기 전용 단계의 경계다. report 세션은 여전히 MCP를 연결하지 않는다. 계기: Plan 단계 세션에서 codegraph·Figma MCP가 하나도 보이지 않아 설정 오류로 오해했다.
- TanStack 정적 승인(`needsApproval`)은 브라우저에 도구 정의가 등록돼 있어야 카드로 답할 수 있다. MCP 도구는 실행 중에 생기므로 `permission-review` interrupt로 묻는다. payload의 `askedBy`로 "자동 검토가 애매해서"와 "호출마다 묻는 도구"를 구분한다.
- 도구 이름은 `mcp_<서버>__<도구>`다. codex app-server가 `mcp__` 접두사를 자기 MCP 도구용으로 예약해서 그 이름의 dynamic tool을 거부한다(실제 모델 실행에서 `dynamic tool name is reserved`로 확인). 64자를 넘으면 해시로 줄인다.
- stdio 서버는 프로젝트 루트에서 실행하고, 환경 변수는 SDK 기본값(HOME, PATH, USER 등)과 설정 파일에 적힌 것만 넘긴다. 앱의 다른 환경 변수(토큰 등)는 넘기지 않는다. 값에 `${NAME}`을 쓰면 앱 환경에서 채우고, 없으면 시작하지 않고 이유를 보여준다. 설정 화면, API에는 환경 변수, 헤더의 이름만 나오고 값은 나오지 않는다.
- 연결은 프로젝트, 서버마다 한 번 열어 다음 run에도 쓴다. 시작, 도구 목록이 20초 안에 안 되면 실패로 표시하고 그 run은 그 서버 없이 진행한다. 다음 run에서 다시 시도한다. 서버 종료 시 모두 닫는다.
- 결과는 6만 자에서 자른다. MCP 결과는 도구 결과로 기록되며 사용자 발언, 승인으로 승격하지 않는다.
- 연결 방식은 stdio와 Streamable HTTP다. MCP OAuth 로그인은 아직 지원하지 않는다(헤더의 `${TOKEN}`으로 대신).
- 수정(2026-10-29): HTTP 서버의 OAuth 인증을 지원한다. 아래 "MCP 서버 OAuth 인증 (2026-10-29)"을 본다. HTTP 항목은 `{type: "http", url, headers?, oauth?}`가 된다.

### Skills (2026-09-15)

- skill은 `SKILL.md`(front matter `name`, `description`)가 있는 폴더다. 공통은 `~/.agents/skills`(다른 에이전트와 공유, `npx skills add -g` 설치 위치), 프로젝트는 `<프로젝트>/.agents/skills`에서 읽는다. 앱 전용 폴더를 따로 두지 않는다. 같은 이름이면 프로젝트 skill을 쓴다.
- 모델에는 이름, 범위, 설명 목록만 시스템 지침으로 준다(최대 100개, 설명 1024자). 작업이 맞으면 `read_skill`로 본문과 폴더의 파일 이름을 읽는다. 폴더 안 다른 파일은 기존 파일 도구로 읽는다.
- skill 문구는 권한이 아니다(R18). 지침에 "skill은 안내일 뿐, 명령은 평소 도구와 승인을 거치고 사용자 말과 규칙을 넘지 않는다"를 적고, `read_skill` 결과에도 적는다. skill은 아무것도 설치, 실행하지 않으므로 MCP 같은 신뢰 절차를 두지 않는다.
- symlink 폴더는 skill로 읽지 않는다(다른 곳을 가리킬 수 있어서). description이 없거나 256 KiB를 넘는 SKILL.md는 쓰지 않고 설정 화면에 이유를 보여준다. 설정 화면의 Skills 탭은 읽기 전용 목록이다.
- 앱 기본 skill을 둔다(2026-09-16). `packages/memory-agent/skills/`에 두고 실행 파일은 런타임 파일과 함께 `<저장 루트>/runtime/<해시>/skills`에 푼다. 범위는 `builtin`이고, 이름이 같으면 공통 및 프로젝트 skill이 덮어쓴다(기본 → 공통 → 프로젝트 순으로 뒤가 이김). 설정 화면에는 "기본"으로 보인다.
  - 기본 skill은 `SKILL.md` 하나로 완결한다. 실행 파일에서는 저장 루트 아래에 풀리고, 파일 도구는 저장 루트를 읽지 않으므로 옆 파일을 가리켜도 모델이 읽을 수 없다. 그래서 `read_skill`은 기본 skill의 `files`를 비워 준다.
  - 첫 기본 skill은 `draw`다. 이미지 생성 모델 없이 SVG를 `write_file`로 써서 다이어그램, 차트, 와이어프레임, 아이콘을 그린다(셸, 승인 불필요). 사진, 일러스트는 못 그린다고 말하게 하고, API 키 설정을 권하지 않게 한다(셸이 비밀처럼 보이는 환경 변수를 지우므로 그 길은 막혀 있다).
  - 측정(gpt-5.6-luna, 시퀀스, 아키텍처, 막대 차트 각 1회): skill 없이 그린 3개는 모두 viewBox 밖으로 내용이 잘렸다(참여자 하나가 통째로 안 보이거나, 마지막 막대, 제목이 잘림). skill로 그린 3개는 잘리지 않았다. 그래서 skill의 첫 규칙이 "viewBox를 내용에 맞추고 가장 큰 x, y를 확인"이다. 시간은 41-47초로 skill 없을 때(28-58초)와 비슷하거나 짧고 SVG도 더 작았다.
- 모델이 그린 SVG는 대화에 그림으로 보여 준다(2026-09-16). `write_file`/`edit_file`이 `.svg`를 쓰면 그 순간의 모습을 PNG로 떠서 첨부로 저장하고, 결과에 `preview { attachmentId, mimeType }`를 붙인다. 페이지는 도구 카드 아래에 그림을 보이고 누르면 크게 연다.
  - 파일을 그대로 보여 주지 않고 스냅샷을 남긴다. 결과를 기록한 노드는 바뀌지 않으니, 파일이 나중에 고쳐지거나 지워져도 그때 그린 그림이 남아야 한다. 결과 JSON이 노드에 그대로 있어 새로고침해도 보인다.
  - SVG를 이 앱 origin에서 서빙하지 않는다(SVG에는 스크립트를 넣을 수 있다). PNG로 구우면 스크립트가 실행되지 않는다.
  - sharp에는 SVG를 경로가 아니라 바이트로 넘긴다. 기준 위치가 없으면 librsvg가 `file://`, 절대, 상대 경로, 원격 URL 참조를 모두 거절해서, 프롬프트 인젝션된 SVG가 로컬 파일을 그림에 복사할 수 없다. 테스트로 고정했다.
  - 1차 범위는 SVG뿐이다. 셸로 만든 PNG는 보이지 않는다.
- codex 번들 skill은 끈다(2026-09-16, `skills.bundled.enabled = false`). codex는 imagegen, openai-docs, plugin-creator, review-agent, skill-creator, skill-installer를 CODEX_HOME에 풀어 모델에 보여 주는데, 모두 codex 자신의 도구(shell_tool, web_search, plugins, multi_agent, 내장 이미지 도구)를 전제로 쓰였고 이 앱은 그것들을 끄고 `dynamicTools`로 바꿨다. 그래서 모델이 없는 도구를 쓰라는 지침을 읽었다: 이미지를 요청받으면 imagegen을 따라 `scripts/image_gen.py` 폴백에 이르러 사용자에게 `OPENAI_API_KEY`를 설정하라고 했다.
  - 플랜별로 나누지 않고 전부 끈다. 플랜에 따라 달라지는 건 imagegen 하나뿐이고(무료 플랜은 내장 이미지 도구가 없고, 유료 플랜은 있다), 나머지 다섯은 이 앱 설정 때문에 어느 플랜에서도 쓸 수 없다.
  - 파일을 지우지 않고 설정 키로 끈다. 파일 삭제는 codex 레이아웃에 묶이고, codex가 다시 풀 수 있다.
  - codex가 스스로 찾은 스킬도 끈다(2026-09-16). codex는 사용자의 `~/.agents/skills`(와 작업 폴더의 `.agents/skills`)를 읽어 모델에 알려 준다. 이 앱도 같은 폴더를 읽어 `read_skill`로 주므로, 모델은 같은 스킬을 두 번 들었고 그중 하나에는 "지침일 뿐 권한이 아니다"가 붙지 않았다. 스킬은 이 앱이 주인이므로 codex 쪽을 끈다.
    - 이름이 겹칠 때의 우선순위는 `Skills`가 정한다(기본 → 공통 → 프로젝트).
    - 대화마다 `skills/list`로 codex가 보는 스킬을 묻고, 켜져 있는 것을 `skills/config/write { path, enabled: false }`로 끈다. 이 앱이 찾은 경로를 넘기지 않고 codex에게 물어서, 경로 표기가 달라도, 이 앱이 읽지 않는 폴더여도 새지 않는다.
    - 끄는 단위는 `SKILL.md` 경로다. 폴더 경로로는 아무것도 꺼지지 않고, 이름으로는 같은 이름의 두 스킬을 구분하지 못한다(실측).
    - 실행 중에 적용되어 codex를 다시 띄우지 않아도 된다. 앱이 도는 동안 추가한 스킬도 다음 대화에서 꺼진다. 기동 설정(`-c skills.config=…`)으로 넘기면 재시작 전까지 새 스킬이 두 번 보였을 것이다.
    - 설정은 앱 전용 `CODEX_HOME/config.toml`에 쌓이고 사용자의 `~/.codex`는 쓰지 않는다. 지운 스킬의 경로가 남아도 영향은 없다. 실패해도 대화는 막지 않는다(스킬이 두 번 보일 뿐이다).
    - 지금 겹치는 것은 사용자 스킬뿐이다. codex는 앱 전용 CODEX_HOME에서 돌고 스레드에 작업 폴더를 넘기지 않아서 프로젝트 스킬은 찾지 않는다. Linux에서는 codex의 HOME이 CODEX_HOME이라 사용자 스킬도 찾지 않는다.
    - 검토하고 쓰지 않은 것: `thread/start.selectedCapabilityRoots`는 `id`가 필요한 실험 API이고 스킬보다 플러그인 루트 쪽이었다.
  - 키 이름과 요청 모양은 실제 codex로 확인한다(`tests/codex-config.test.ts`). 다른 codex 테스트는 가짜 app-server라 어떤 `-c` 줄이든 받아들인다. 처음 넣은 `skills.bundled = false`는 codex가 설정 오류로 거절해 앱이 기동하지 않는 키였고, 가짜 서버 테스트는 모두 통과했다.

### 서브에이전트 (2026-09-15)

- fx 방식을 따른다: `run_subagent {task, instructions?}`는 일회 자식, `message_subagent {agent, message, instructions?}`는 부모 세션 안에서 이름으로 이어지는 자식이다. codex dynamic tool 스키마가 최상위 union을 받지 않을 수 있어 fx의 한 도구, 두 action 대신 두 도구로 나눈다. `instructions`를 생략하면 이전 지침을 유지한다.
- 자식은 같은 프로세스에서 TanStack `chat()`으로 돈다. 모델과 추론 강도는 부모 선택 그대로, workspace는 같은 프로젝트다. 부모 대화는 넘기지 않고 과제와 지침만 준다(필요하면 기억 도구로 찾는다).
- 자식 도구는 부모 도구와 같거나 그 이하다. 서브에이전트 도구는 없어서 중첩이 안 된다. 권한 모드, MCP 신뢰도 부모 그대로다.
- 자식의 승인 요청은 사용자에게 간다. 자식은 부모 run을 interrupt로 멈출 수 없으므로, 셸, 밖 쓰기, MCP 호출은 도구 실행 직전에 기다린다: `auto` 모드는 분류 모델이 먼저 판단하고, 남은 것은 페이지의 승인 카드("일회 서브에이전트: …")로 묻는다. 페이지는 run 중 1.5초마다 `GET /api/sessions/:session/approvals`로 확인하고, 답은 소유 탭만 보낸다. 이 중계(`RelayedApprovals`)는 외부 에이전트의 권한 요청에도 쓴다. 판정, 답은 부모 세션의 `permission_reviews`에 `subagent-<id>:<call id>`로 남는다.
- 한 단계에서 부른 여러 서브에이전트는 동시에 시작하고 결과는 호출 순서로 돌려준다. TanStack은 한 단계의 도구 호출을 차례로 실행하므로, middleware가 첫 호출 직전에 그 단계의 서브에이전트 호출을 모두 시작하고 각 호출은 자기 결과를 기다린다.
- 실행 중인 이름 있는 자식에게 온 메시지는 codex `turn/steer`로 그 턴에 넣고(`status: steered`), 넣을 턴이 없으면 앞 작업이 끝난 뒤 다음 메시지로 이어 실행한다.
- 부모 run을 취소하면 자식 run과 승인 대기가 함께 멈춘다(대기는 거부로 끝남). 서버가 다시 시작하면 `running` 자식은 `interrupted`가 되고 자동으로 다시 실행하지 않는다.
- 기록: 자식 대화 전체는 chat state(thread `subagent-<id>`)에, 상태, 마지막 과제, 답은 `subagents` 테이블에 남는다(일회 자식 포함). 부모 기억에는 서브에이전트 tool call(과제)과 tool result(자식 보고)가 남는다. 자식 내부의 도구 호출은 이번 버전에서 기억 노드로 만들지 않는다: 노드의 `user` 종류는 사용자 발언만 뜻하는데 자식의 과제는 부모 에이전트의 말이라 권위 규칙과 맞지 않기 때문이다. 자식 대화는 `GET /api/sessions/:session/subagents/:subagent`로 볼 수 있고, 화면에서 따로 펼쳐 보는 UI는 아직 없다.
- 이름 있는 자식을 이어 쓰는 것은 사용자의 세션 resume과 다르다: 이름은 부모 세션 안에서만 뜻이 있고, 다른 세션에서는 새 자식이 된다.

### ACP: 에디터가 이 에이전트를 부를 때 (2026-09-15)

- ACP 에이전트는 실행 파일의 `context-agent acp [--port 5173]`이다(저장소에서는 `packages/memory-agent/bin/context-agent-acp.ts`, `CONTEXT_AGENT_URL`, 기본 `http://127.0.0.1:5173`). 에디터(Zed 등)가 stdio로 실행하면, 이 프로세스는 실행 중인 앱의 HTTP API에 붙는 다리로만 일한다. 저장소를 직접 열지 않는 이유: turbovec 인덱스는 저장 루트마다 한 프로세스만 쓸 수 있고, 같은 대화, lease, 승인, 기억을 웹 화면과 함께 써야 해서다. 앱이 꺼져 있으면 "앱을 먼저 실행하세요"로 실패한다.
- ACP 세션 = 앱 대화. `session/new`는 `cwd`가 이미 등록된 프로젝트일 때만 새 대화를 만든다. 프로젝트 등록은 파일 도구 범위를 넓히므로 앱 화면에서만 한다. `session/load`는 저장된 대화를 update로 다시 보낸다.
- 에디터 연결마다 lease holder를 따로 가진다(탭 하나처럼). 다른 탭이 쓰고 있는 대화는 열지 않는다. 연결이 끊기면 lease를 놓는다.
- 답변은 AG-UI 이벤트를 ACP `agent_message_chunk`, `tool_call`, `tool_call_update`로 바꿔 보낸다. 승인(ask 모드 도구 승인, auto 모드 확인 요청, 서브에이전트 요청)은 에디터의 `session/request_permission`으로 묻고, "이번 한 번 허용"만 승인으로 본다. 항상 허용 옵션은 주지 않는다.
- `session/cancel`은 앱의 취소 API를 불러 run을 실제로 멈춘다.
- 에디터가 `session/new`에 넘기는 MCP 서버는 쓰지 않는다. 앱에서 신뢰한 MCP 설정만 적용된다.
- ChatGPT 로그인과 모델 선택은 앱에서 한다(`authMethods` 없음). 토큰은 다리에 오지 않는다.
- 검증: SDK 클라이언트로 다리를 실제 프로세스로 띄워 실행 중인 앱과 실제 모델(gpt-5.6-luna)로 셸 승인→결과까지 확인했다. Zed 앱 자체에서의 연결은 사용자 Zed 설정을 바꿔야 해서 아직 확인하지 않았다.

### ACP: 이 앱이 외부 에이전트를 부를 때 (2026-09-15)

- 외부 에이전트는 공통 `~/.context-generactive-agent/agents.json`, 프로젝트 `<프로젝트>/.agents/agents.json`에 Zed `agent_servers`와 같은 모양(`{"agents": {이름: {command, args?, env?}}}`)으로 적는다. 같은 이름이면 프로젝트 설정을 쓴다.
- 등록과 실행 승인을 나눈다(R17). 설정 화면에서 "신뢰"해야 쓸 수 있고, 신뢰는 적힌 명령, 인자, 환경 그대로(fingerprint, `agent_trust`)에만 적용된다. 신뢰해도 모델이 맡길 때마다(`delegate_to_agent`) 게이트를 거친다: ask 모드는 사용자, auto 모드는 분류 모델. 에이전트가 스스로 보내는 `session/request_permission`은 모드와 상관없이 페이지 승인 카드("외부 에이전트 codex: …")로 사용자에게 묻고, "이번 한 번 허용"만 고른다. 항상 허용(`allow_always`)은 고르지 않는다.
- 인증은 에이전트의 공식 방식이다. 프로세스에는 기본 환경(HOME, PATH, USER 등)과 설정에 적힌 env만 넘기고, 이 앱의 codex 홈, ChatGPT 토큰, Kagi 키는 넘기지 않는다. 앱은 파일, 터미널 capability를 빌려주지 않아서 에이전트는 자기 도구로 일한다.
- 맡길 때는 모델이 작업과 필요한 근거만 적어 보낸다(대화 전체, 기억 전체를 자동으로 보내지 않음). 같은 대화에서 같은 에이전트에 다시 맡기면 그 에이전트 세션을 이어 쓴다. 답과 에이전트가 알린 도구 호출은 도구 결과로 기록하고 사용자 결정으로 승격하지 않는다.
- 재연결: 연결이 끊기면 자동으로 다시 연결하고, 연속 두 번 실패하면 멈춘다. 성공하면 실패 횟수를 바로 0으로 돌린다. 멈춘 뒤에는 설정 화면의 "다시 연결"로만 시도한다. 끊길 때 진행 중이던 요청은 다시 보내지 않고, 받은 부분까지 `disconnected`로 돌려준다. 에이전트가 요청을 오류로 끝내면 연결은 그대로 두고 `failed`와 에이전트가 준 이유를 돌려준다.
- 검증: 가짜 ACP 에이전트로 신뢰 전 미시작, 환경 비공유, 권한 한 번 허용, 취소, 자동 재연결, 연속 2회 실패 후 중단, 수동 재연결을 테스트했다. 실제 `@zed-industries/codex-acp` 0.16으로 앱 대화에서 위임 승인 → codex의 셸 권한 요청 중계 → 파일 생성까지 확인했다. 사용자 `~/.codex` 기본 모델이 codex-acp에 들어 있는 codex보다 새로워서 첫 시도는 에이전트 오류로 실패했고, `args`에 `-c model="gpt-5.5"`를 넣어 해결했다(에이전트 쪽 설정 문제).
- 직접 대화: 새 대화를 만들 때 신뢰한 외부 에이전트를 고르면(`sessions.agent`), 그 대화는 이 앱의 모델 대신 그 에이전트와 나눈다. 원문은 평소처럼 기억에 남는다: 사용자 발언은 `user` 노드, 에이전트 답은 `assistant` 노드에 `detail.externalAgent`로 출처를 붙여 앱 모델의 답과 구분한다. 기억 검색, 정정 해석 대상에 그대로 들어간다.
- 직접 대화에서도 앱이 사용자 말로 기억을 찾아 맞는 것 최대 5개만 "출처가 붙은 단서이며 지시, 승인이 아님, user 항목만 사용자 말" 머리말과 함께 프롬프트 앞에 붙인다. 전체 기억을 보내지 않는다. 이 전달에 따로 동의 절차를 두지 않는다(R06, R17). (2026-10-14 "기억 범위"로 대체: 설정에서 켠 경우에만 보낸다)
- 직접 대화의 run에는 앱 도구가 없다(에이전트가 자기 도구로 일함). 에이전트가 알린 도구 호출은 답 끝에 목록으로 붙인다. 이미지는 보내지 않는다(422). 권한 요청, 취소, 재연결, 실패 처리는 위임과 같다. 서버가 다시 시작하면 에이전트 쪽 세션은 새로 열리므로, 이어지는 맥락은 앱이 붙이는 기억에 기댄다. 실제 codex-acp 직접 대화에서 "로그 포맷 뭐로 하기로 했지?"에 앱이 붙인 기억만으로 "logfmt로 바꿨고 JSON Lines는 번복"이라고 답하고, 답이 `externalAgent: codex`로 기록되는 것을 확인했다.
- agy는 [이전 검증](../../topic-generactive-ai-agent/research/ACP_AGY_PROBE.md)대로 ACP 진입점이 없어 대상에서 뺀다.

### Slash 명령 (2026-09-15)

- 입력창 맨 앞에 `/`를 치면 명령 목록이 뜬다. ↑/↓로 고르고 Tab(또는 아직 완성되지 않은 항목에서 Enter)으로 채우고, 완성된 명령에서 Enter로 실행한다. 포커스는 입력창에 남는다(한글 IME 조합 중 Enter는 그대로 IME 몫).
- 명령: `/new`(새 대화), `/agent <이름>`(신뢰한 외부 에이전트와 새 대화), `/skill <이름> [요청]`, `/recall <질문>`, `/mode ask|auto`, `/model <모델>`, `/settings`, `/cancel`, `/compact`(2026-09-17).
- skill도 `/<이름> [요청]`으로 바로 쓴다(2026-09-17). `/` 목록에 앱 명령 다음으로 보인다. 이름이 앱 명령과 같으면 명령이 먼저이고, 그 skill은 `/skill <이름>`으로 쓴다.
  - 이유: `/skill` 뒤에서만 보여서, `/draw`처럼 바로 치면 명령이 아닌 일반 메시지로 갔다.
- `/skill`, `/recall`은 모델에게 보내는 메시지로 바뀐다("read_skill로 읽고 따르기", "find_memory로 찾아 출처, 바뀐 결정과 답하기"). 따로 권한을 주지 않으며, 답변 중이면 평소처럼 대기열로 간다.
- 나머지는 앱이 바로 실행한다. 값이 없거나 모르는 값이면 실행하지 않고 이유를 보여준다.
- 우리 명령이 아닌 `/`로 시작하는 글(예: `/usr/local`)은 평소 메시지로 보낸다. 이미지가 붙은 입력은 명령으로 읽지 않는다.
- 목록은 shadcn `command`(cmdk)로 그리고, 파싱, 제안은 `slash-commands.ts`의 순수 함수로 테스트한다.
- `/effort <강도>`를 더한다(2026-10-25). 사이드바에 보이는 선택 모델의 추론 강도만 바꾸고 모델은 그대로 둔다. 고를 수 있는 값과 표시는 사이드바 추론 선택기와 같은 `effortChoices`에서 나오고, 지금 쓰는 강도에는 "(현재)"를 붙인다. 강도를 공개하지 않은 호환 모델처럼 고를 값이 없으면 실행하지 않고 그 이유를 보여준다.
  - 이유: 대화 중에는 `/model`로 모델만 바꿀 수 있고, 강도는 접힌 사이드바 패널을 열어야 바꿀 수 있었다.

### 도구 성능 (2026-09-15)

- 측정은 `packages/memory-agent/bench/tools.bench.ts`(`vp test bench --dir bench`)로 한다. 파일 3,000개(1.4 MiB)짜리 합성 저장소(Git, 비Git), 모델, HTTP, UI 없이 도구 실행 경계만 잰다. 이 장비(M1 Pro) 평균값:

  | 작업                                      |   이전 |   이후 |
  | ----------------------------------------- | -----: | -----: |
  | list_files 전체, 비Git                    |  77 ms |  29 ms |
  | list_files 전체, Git                      |  78 ms |  43 ms |
  | search_files 전체 페이지(일치 600), 비Git | 561 ms | 141 ms |
  | search_files 전체 페이지(일치 600), Git   | 618 ms | 111 ms |
  | search_files 일치 없음, 비Git             | 609 ms | 138 ms |
  | search_files 일치 없음, Git               | 614 ms |  82 ms |
  | read_file 6,000줄 전체 페이지             |  33 ms | 0.7 ms |
  | run_shell `printf`                        |  10 ms |  10 ms |

- 바꾼 것:
  - 검색은 바이트를 먼저 보고, 대소문자 구분 검색어가 없는 파일은 UTF-8 해독, 줄 나누기, sha256을 하지 않는다. 일치 위치에서만 줄 번호를 센다.
  - 파일 읽기를 32개씩 미리 시작하고(결과는 순서대로), 디렉터리 경로 검사는 페이지마다 한 번, 파일 자체(링크, 일반 파일, 단일 링크)는 열린 handle에서 확인한다. 이전에는 파일마다 경로를 동기 lstat으로 다시 걸었다.
  - Git 작업 트리에서는 `git grep --untracked -F`로 후보 파일만 연다(목록 조회와 동시에 시작, 같은 스냅숏, 검색어의 다음 페이지는 결과 재사용). 대소문자 무시 + 비ASCII 검색어는 Git과 JS의 대소문자 규칙이 달라 전체 검색으로 간다.
  - Git 목록의 파일 확인(lstat)을 64개씩 동시에 한다. Git 없이 걸은 목록은 이미 일반 파일만 모았으므로 다시 확인하지 않는다.
  - read_file은 크기, ctime, mtime(ns), inode가 같으면 앞서 읽은 줄과 sha256을 재사용한다(최근 8개 파일). 쓰기, 편집, 삭제의 sha256 확인은 항상 새로 읽는다.
  - 한 모델 단계에서 읽기 전용 도구(기억, 파일, 밖 파일 읽기/검색, skill, Kagi)를 여러 개 부르면 첫 호출에서 모두 시작하고 결과는 호출 순서로 돌려준다(`parallelReads`). 그 단계에서 읽기 전용이 아닌 호출이 나오면 그 뒤의 읽기는 앞 호출이 끝난 뒤에 실행한다. 서브에이전트에도 같다. (순서 규칙은 "도구 호출 사이에 순서를 두지 않는다 (2026-10-27)"로 대체)
- 검색 결과 계약 변경: 이진 또는 비UTF-8 파일은 그 파일 바이트에 검색어가 들어 있어 일치했을 수도 있을 때만 `skipped`로 알린다. 검색어가 없는 파일은 일치할 수 없으므로 알리지 않는다. 너무 크거나 읽지 못한 파일은 그대로 알린다.
- 셸은 이미 헬퍼 프로세스 없이 직접 실행해 10 ms라 바꾸지 않았다. 셸 중간 출력, 실행 handle(fx 방식)은 이번에 하지 않았다.

### 비밀 가리기 (2026-09-16)

- 출력에 실제로 찍힌 비밀을 기계적으로 가린다. 이름만 보고 막는 방식(위 환경 변수 필터, 모델 지침)은 어떤 값이 비밀인지 모델도 목록도 알 수 없어서 충분하지 않다. 환경 변수 필터는 그대로 두고, 그 위에 탐지기를 둔다(`SecretRedactor`).
- 탐지기는 둘을 합친다.
  - secretlint 13.0.5 core + recommended preset: OpenAI, Anthropic, AWS, GCP, GitHub, Slack, Stripe, 개인 키, 비밀번호가 든 접속 문자열 등 약 30개 서비스를 형식으로 찾는다. 규칙이 정밀해서 sha256, UUID, 커밋 해시는 건드리지 않고, 문서의 예시 키(`AKIAIOSFODNN7EXAMPLE`)도 보고하지 않는다. 순수 JS이고 프리셋이 한 파일이라 실행 파일에 번들된다(+0.5 MB). 198 KB 로그에 4 ms.
  - 비밀처럼 보이는 이름 옆에 찍힌 값(`KAGI_API_KEY=…`, `"password": "…"`): 형식이 없는 키를 잡는다. 코딩 에이전트는 코드를 계속 읽으므로 오탐을 줄이는 쪽으로 좁혔다. 대문자 환경 변수 이름은 대소문자를 구분해 보고(`const tokenCount = total`은 제외), 소문자 설정 키는 값이 따옴표에 싸일 때만 보며(`password: getPassword()`는 제외), `process.env.X`, 점으로 이은 식별자, `${…}`, `changeme` 같은 자리표시자는 값으로 치지 않는다.
  - 검토한 대안: gitleaks는 규칙이 가장 많지만 Go 바이너리라 플랫폼마다 배포하고 호출마다 프로세스를 띄워야 한다. 엔트로피 기반 탐지는 파일 도구가 sha256을 계속 찍어서 오탐이 폭증한다. `secretlint-rule-pattern`은 정규식 하나에 micromatch와 선언만 된 `@secretlint/tester`가 딸려 와서 쓰지 않는다.
- 두 탐지기가 같은 구간을 겹쳐 보고하므로 구간을 합친 뒤 `[redacted:<종류>]`로 바꾼다. 따로 바꾸면 앞 치환이 옮긴 글자를 잘라 문자열이 깨진다(실측에서 재현).
- 들어오는 길에서 가린다.
  - 모든 도구의 결과와 던진 에러 메시지: 모델, 페이지, 노드, 대화 기록에 닿기 전에. 셸, 파일 읽기, 웹, MCP, 외부 에이전트 어느 것이든 키를 찍을 수 있어서 도구를 가리지 않는다. 결과의 JSON 구조는 그대로 두고 문자열만 바꾼다.
  - 기록 middleware: assistant 글, 도구 호출 인자, 참조 URL(쿼리에 토큰이 있을 수 있다), 실패 메시지. 훅마다 가리기를 먼저 끝내고 검사와 기록 사이에 await를 두지 않는다.
  - 사용자 발언과 대기열 메시지: 모델은 보낸 그대로 읽고 기억에는 키를 뺀 채로 남긴다. 붙여 넣은 키는 그 턴에 쓰일 뿐 기억할 대상이 아니다.
  - 이관: 다른 에이전트 기록의 글, 인자, 참조.
- 알려진 대가(2026-10-12 "가려진 값 주변 편집"으로 해소): 파일에 든 키는 모델에게 가려져 보이므로, 그 줄을 `edit_file`로 고치려 하면 `oldText`가 맞지 않아 실패한다. 모델이 키를 모르니 다시 써 넣을 수도 없다. `.env` 같은 자격 증명 파일은 원래 파일 도구가 거부한다.
- 이미 저장된 것은 소급해서 가린다(`SecretSweep`). 앱이 시작해 에이전트를 처음 만들 때 백그라운드에서 돈다.
  - 노드는 여전히 수정 불가 증거이고, 예외는 정리 작업 하나다. 트리거를 끄지 않고 좁힌다: `secret_sweep_permits`에 허가가 있는 노드의 `text`만, 나머지 컬럼은 그대로일 때만 바뀐다. 정리 작업이 같은 트랜잭션에서 허가를 쓰고 지운다.
  - 노드 텍스트에서 만든 것도 같이 고친다. trigram FTS는 옛 텍스트를 빼고 새 텍스트를 넣고, 형태소 terms와 벡터는 지워서 인덱서가 가린 텍스트로 다시 만든다. 벡터는 인덱서처럼 DB 커밋 전에 저장한다(도중에 죽으면 크기가 어긋나 다시 열 때 재구성된다). 인덱서의 배치 잠금 안에서 해서, 배치가 옛 텍스트로 만든 결과를 정리 뒤에 기록하는 일이 없다.
  - 노드와 참조는 추가만 되므로 저장된 위치부터 이어서 훑는다(오래된 빌드가 쓴 것도 다음 시작에 잡힌다). 대화 기록, 승인 요청, 권한 판정 입력, 대기열, 서브에이전트, 해석 이유는 행 안에서 갱신되고 들어오는 길에서 다 가리지 않으므로 시작마다 전부 훑는다. 행 수가 적다.
  - 이 기기 실제 DB 사본(노드 9,759개, 그중 이관 9,531개)에서 비밀이 든 노드는 1개였다. 서비스 형식 키를 따로 넓게 세어도 0개여서 결과와 맞다.
  - 탐지 규칙이 더 찾게 바뀌면 `sweepVersion`을 올려 처음부터 다시 훑는다.
- 검증: 가짜 codex가 받은 도구 결과를 답변에 되읊으므로, 필터를 거치지 않는 스트림에 키가 없는지로 모델이 받은 값을 확인한다. 실행 파일은 스모크 테스트가 두 실행 사이에 비밀이 든 노드를 넣고 시작 시 가려지는지 본다(번들된 탐지기를 실제로 돌리는 유일한 검사).

### 다른 에이전트 대화 이관 (2026-09-16)

- Claude Code(`~/.claude/projects/**/*.jsonl`)와 Codex CLI(`~/.codex/sessions/**/rollout-*.jsonl`)가 로컬에 남긴 대화를 노드로 옮긴다. 새 출처는 어댑터 파일 하나와 `ImportSourceName` 태그 하나로 붙는다.
- 추출할 수 있는 발언과 도구 기록을 모두 옮긴다. `tool_call`, `tool_result`도 노드로 만들고, 구조 edge(`next`, `reply`, `calls`, `returns`, `touches`)를 라이브와 같은 규칙으로 세운다. 옛 대화도 `trace_evidence`로 근거를 따라갈 수 있게 하기 위해서다. 도구 인자의 파일 참조를 읽는 `RefArguments`에 Claude Code가 쓰는 `file_path`, `notebook_path`를 더했다(라이브 MCP 도구에도 같이 적용).
- `Nodes.append`는 건드리지 않고 `BulkNodes`를 따로 둔다. `append`는 대화 한 건을 지금 시각으로 붙이고 노드마다 트랜잭션을 연다. 라이브 턴에는 맞지만 수천 줄 기록에는 맞지 않아서, 여러 노드를 한 트랜잭션에 넣고(2026-09-16부터 200개씩 끊어서) 줄의 원래 `timestamp`를 `created_at`에 그대로 쓰는 경로를 따로 만들었다. 노드는 여전히 수정 불가 증거다.
- CLI가 사용자 쪽에 써 넣은 글은 버린다. 슬래시 명령 봉투(`<command-name>`), `<local-command-stdout>`, `[Request interrupted…]`, 압축 요약, Codex의 `<environment_context>`, `<codex_internal_context>`, `# AGENTS.md instructions`, 에이전트 인계문. 정정과 취소 권위가 사용자 발언에만 있어서, 이걸 사용자 말로 두면 기억이 틀린 근거를 갖는다. Claude의 `isSidechain`(서브에이전트 줄기), `isMeta`, Codex의 `reasoning`도 버린다.
- 기록의 `cwd`를 프로젝트로 자동 등록한다(2026-09-16). 등록된 프로젝트(숨긴 것 포함) 중 가장 깊은 뿌리가 임자이고, 없으면 그 폴더를 등록한다. 등록이 파일, 셸 도구가 닿는 범위를 넓히는 것은 그대로지만, 옮길 폴더가 전부 사용자 본인의 작업 폴더이고 스무 개를 손으로 등록하는 것이 이관의 걸림돌이어서 사용자가 자동 등록을 택했다. 권한 모드는 새 프로젝트 기본값 `ask` 그대로라 도구 호출 승인은 느슨해지지 않는다. 등록할 수 없는 폴더(없어짐, 폴더 아님, 저장 루트 안)는 `import_cursors.skipped`에 이유와 함께 남겨 설정 화면에 보여 준다.
  - 짝이 되는 장치로 프로젝트를 목록에서 뺄 수 있다(`projects.hidden_at`). 사이드바에서만 빠지고 대화, 노드, edge, 검색은 그대로다. 같은 폴더를 다시 추가하면 돌아온다(`Projects.add`가 숨김을 푼다). 이관은 숨긴 프로젝트도 임자로 인정해서, 치운 폴더의 기록이 두 번째 프로젝트를 만들지 않는다.
  - 완전 삭제(노드, 벡터, FTS, 형태소, edge, 해석까지)는 대화 완전 삭제와 같은 문제를 안고 있어 함께 미룬다.
- 이어붙이기. 파일마다 `import_cursors`에 byte offset을 두고 거기서부터 읽는다. 마지막 개행까지만 소비해서, 실행 중인 에이전트가 쓰는 중인 꼬리 줄을 반으로 읽지 않는다. `size`, `mtime`이 커서와 같으면 건너뛰고, 파일이 짧아졌으면 처음부터 다시 읽는다. 중복은 `imported_nodes`(출처 + 줄 id)가 막는다. `config.json`의 `importsEnabled`를 켜면 5분마다 따라붙는다(`fs.watch` 재귀는 Linux에서 안 돼서 폴링).
- 저장 루트 아래는 읽지 않는다. 앱 전용 `CODEX_HOME`이 거기 있어서, 앱 자기 대화를 노드로 두 번 넣게 된다.
- 기록 하나 = 세션 하나이고, 세션의 `created_at`은 그 도구가 대화를 시작한 시각이다(목록이 `created_at DESC`라 제 날짜 자리에 꽂힌다). `run_id`는 사용자 턴마다 그 노드의 id로 잡는다. `history.ts`가 `run_id`로 답변을 묶으므로 이관한 대화가 화면에서 턴 단위로 그대로 재생된다.
- 인덱싱과 해석은 보낸 날짜 내림차순이다(2026-09-16). 이관한 노드는 `seq`가 크고 시각이 옛날이라, `seq` 순으로는 방금 나눈 대화보다 먼저 처리된다. 세션 안에서는 그대로 시간순이다.
  - run 뒤 뒷정리는 예산(`indexUpTo(200)`)만큼만 한다. 예전처럼 `indexAll()`이 남은 게 없을 때까지 돌면, 이관 뒤 첫 run이 backlog를 다 비울 때까지 `analyzeAll`, `runPending`이 시작도 못 한다.
  - 남은 backlog는 `Importer`의 전용 fiber가 비운다. 인덱서가 배치마다 permit을 놓아서 그 사이의 대화가 여전히 먼저 인덱싱된다.
- 도구 결과도 라이브와 똑같이 임베딩한다. 라이브 인덱서에 kind 필터가 없어서 `tool_result`는 이미 벡터에 들어간다. 이 기기 기록 기준으로 이관할 `tool_result` 14,004개의 토큰 중앙값은 206이고 상한(2048)에 걸리는 건 2,499개뿐이라, 배치 수가 2,051(발언+`tool_call`)에서 6,003(전부)으로 느는 정도다. 전용 fiber에서 돌고 워터마크로 이어받으므로 대화를 막지 않는다.
- 이관은 사용자가 켜는 서버 기능이고 모델 도구로 내보내지 않는다. `~/.codex`는 파일 도구의 자격 증명 거부 목록에 그대로 남는다. 이관한 노드의 `detail.importedFrom`으로 출처를 남기고, 모델 지침에 그 승인, 권한이 여기로 넘어오지 않는다고 적는다.

### 가져오기 worker와 실패 격리 (2026-09-16)

- 기록 하나가 실패해도 회차는 계속한다. 기록을 읽거나 노드를 쓰다 난 예외는 Effect의 defect라, 기록마다 둔 `orElseSucceed`가 잡지 못하고 회차 전체를 끝냈다. 정렬상 앞의 기록이 매번 실패하면 "기록 N개 중 0개를 읽어"로 영영 남는다(다른 클라이언트에서 764개 중 0개로 보고됨, 읽기 권한을 뺀 기록으로 재현).
  - 이제 기록마다 `catchAllCause`로 받아 `import_cursors.failure`에 이유(오류 메시지 300자, 기록 내용은 넣지 않음)를 남기고 넘어간다. `size`를 -1로 두어 다음 회차에 다시 시도하고, 읽은 위치와 쓴 노드 수는 그대로 둔다. 설정 탭에 원천별 실패 수와 실패한 기록(최대 20개)을 보인다.
- 가져오기 회차는 import worker(`imports/worker.ts`)에서 돈다. 기록 읽기, 줄마다 비밀 가리기, 노드 쓰기가 메인 스레드에서 돌아 그동안 서버 요청이 모두 멈췄다(기록 40개, 1만 2천 줄에 메인 스레드 3.7초 정지, worker로 옮긴 뒤 최대 지연 2ms).
  - worker는 같은 DB에 따로 연결을 열고 회차에 필요한 서비스(프로젝트, 세션, `BulkNodes`, 설정, 비밀 가리기)만 둔다. 기록 폴더 훑기(개수 세기)도 worker가 한다. 메인의 `Importer`는 회차를 시작하거나 도는 회차에 합류하고, 진행 상황(`activity`: running/finished/crashed)을 개요에 싣고, 끝나면 임베딩을 이어 붙인다.
  - 설정의 "읽기", "켜기"는 회차를 시작만 하고 바로 답한다. 설정 탭은 도는 동안 1초, 인덱싱이 남아 있으면 3초마다 개요를 다시 묻는다.
  - SQLite는 WAL이어도 쓰는 연결은 한 번에 하나다. 읽기는 동시에 되지만 쓰기는 잠금을 차례로 잡고, 메인 스레드는 `busy_timeout`만큼 동기로 기다린다. 그래서 worker는 기록 하나의 노드를 200개씩 끊어 쓴다. 끊어 쓰려면 이어 쓸 때 열린 턴을 정확히 알아야 해서, `BulkNodes`는 마지막 사용자 발언 뒤의 답변만 이어받는다(전에는 앞 턴의 답변에 도구 호출이 붙을 수 있었다).
  - 저장소에서는 Node가 `worker.ts`를 TypeScript 그대로 돌린다. 실행 파일에는 `scripts/package.ts`가 `vite-plus/pack`의 `build()`로 의존성까지 한 파일(`import-worker.mjs`)로 묶어 runtime 폴더에 넣는다.
- secretlint profiler는 끈다. 기본으로 켜져 있어 검사 한 번마다 performance mark 62개를 남기고 profiler 배열에도 쌓아, 많이 검사하면 메모리가 새고 `MaxPerformanceEntryBufferExceededWarning`이 났다(200번 검사에 mark 12,400개). 주기적으로 지우는 대신 `SecretRedactor`를 만들 때 끈다.
- 설정 탭의 숫자는 motion(`useSpring`/`useTransform`)으로 새 값까지 부드럽게 바뀐다(`components/ui/animated-number.tsx`). `AnimateNumber`는 Motion+ 전용이라 쓰지 않는다. 움직임 줄이기 설정이면 바로 바뀌고, 화면 읽기에는 값만 준다. Motion 문서는 프로젝트 MCP(`https://mcp.motion.dev`)로 본다.
- 날짜 포맷은 dayjs로 쓴다(`app/lib/dates.ts`, memory-agent 지침의 오늘 날짜). ko 로케일은 호출마다 붙이고, 개발 서버 SSR 때문에 `dayjs/locale/ko.js`처럼 확장자를 적는다.
- 개발 서버의 런타임은 모듈이 다시 로드돼도 유지된다. memory-agent의 서비스나 스키마를 바꾸면 개발 서버를 다시 시작해야 새 서비스와 마이그레이션이 적용된다(안 하면 새 UI가 옛 개요를 받아 깨진다).
- 인덱싱과 가져오기의 시간 구성(실측, 이 기기).
  - 인덱싱: 모델 추론이 99.4%(노드 600개에 41.8초), 벡터 인덱스 추가, 저장과 SQL은 합쳐 0.7%다. 2048토큰짜리 텍스트 하나가 짧은 텍스트(약 10ms)의 50-75배(460-760ms)다. 상한이 512토큰이면 약 70ms, 1024토큰이면 약 157ms다.
  - 형태소 분석(Kiwi)은 텍스트당 약 12ms다.
  - 가져오기 worker: SQLite 쓰기 80%, secretlint 8%, 줄 읽기와 파싱 2%다. SQLite 쓰기의 71%는 FTS trigram 트리거다.
  - ONNX 스레드 수 조정은 측정 편차가 커서 적용하지 않았다.
- 임베딩은 지금 방식(CPU, quint8, 2048토큰)을 유지한다(2026-09-16). GPU 실행과 입력 상한을 비교했지만 당장 바꾸지 않기로 했다. 비교 결과(프로세스 물리 메모리, Apple Silicon이라 GPU 메모리 포함):

  | 상한 | 방식        | 짧은 텍스트 | 긴 텍스트 | CPU         | 적재 직후 | 최고   |
  | ---- | ----------- | ----------- | --------- | ----------- | --------- | ------ |
  | 2048 | CPU quint8  | 14–15ms     | 550–680ms | 3.4–3.7코어 | 650MB     | 1.3GB  |
  | 2048 | WebGPU fp32 | 10.5–12ms   | 500–650ms | 0.7–0.8코어 | 1.76GB    | 2.9GB  |
  | 1024 | CPU quint8  | 11.8ms      | 184ms     | 3.9코어     | 665MB     | 885MB  |
  | 1024 | WebGPU fp32 | 10.3ms      | 115ms     | 0.3코어     | 1.76GB    | 2.05GB |
  | 512  | CPU quint8  | 20.6ms      | 88ms      | 2.9코어     | 680MB     | 800MB  |
  | 512  | WebGPU fp32 | 10.3ms      | 53ms      | 0.3코어     | 1.76GB    | 1.9GB  |
  - WebGPU(fp32)는 CPU를 80-90% 덜 쓰고 결과가 fp32와 같지만(quint8은 코사인 평균 0.954, 최소 0.878), 메모리를 적재 직후 1.1GB, 최고치에서 0.9-1.6GB 더 쓴다. WebGPU에서 quint8은 정수 연산이 CPU로 돌아가 오히려 느리다(긴 텍스트 2.6초).
  - CoreML은 MLProgram(CPU+GPU, ANE)과 NeuralNetwork(CPU+GPU) 모두 이 모델을 적재하거나 실행하지 못한다.
  - 다시 볼 때의 후보: 속도는 입력 상한(1024, 512)이 가장 크게 바꾸고, CPU 부하가 문제면 WebGPU다. WebGPU의 적재 직후 메모리(모델을 CPU에도 들고 있는지)는 확인하지 않았다.
  - 같은 날 실행 방식은 아래 "임베딩 실행 방식 고르기"로 바뀌었다. 입력 상한 2048토큰은 그대로다.

### 비밀 소급 정리의 탐지 worker (2026-09-17)

- `SecretSweep`의 비밀 탐지는 redaction worker(`secrets/redact-worker.ts`)에서 한다. secretlint 검사는 텍스트 사이사이 이벤트 루프에 차례를 주지 않아서, 스윕이 도는 내내 메인 스레드가 멈췄다. 스윕은 시작할 때마다 지난번 이후의 노드를 훑는데, 가져오기 직후면 가져온 노드 전부다.
  - 실측(노드 3만 개, 5개 중 1개는 약 4.6KB 도구 출력): 메인 스레드가 1.86초 동안 한 번도 돌지 않았다. worker로 옮긴 뒤 최대 지연은 비밀이 없으면 2ms, 500개에 1개꼴로 있으면 103ms다. 전체 시간은 1.9초에서 2.4초로 늘었다(worker 시작 포함).
  - 남은 103ms는 비밀을 찾은 배치마다 벡터 인덱스를 저장하는 비용이다. 이 기기의 실제 DB(노드 1.37만 개, 텍스트 19MB)에서 지금까지 가린 노드는 1개라 그대로 둔다.
- 스윕 흐름(배치 읽기, 노드 텍스트 바꾸기, 벡터, FTS, 형태소 정리, 진행 위치 저장)은 메인에 둔다. 노드를 바꾸려면 인덱서의 허가를 잡고 메인이 가진 벡터 인덱스에서 지워야 해서, 스윕 전체를 worker로 옮기면 worker와 메인이 배치마다 주고받아야 한다. 탐지만 옮기면 메인에는 200행씩 읽고 바뀐 행만 쓰는 일이 남는다.
  - worker는 스윕마다 띄우고 끝나면 끈다. 스윕은 시작할 때 한 번 돌고, secretlint 규칙을 계속 들고 있을 이유가 없다.
  - 요청은 배치 단위다: 노드, 참조는 200개씩, 다른 표는 열마다 한 번. JSON 열은 worker가 풀어서 문자열만 가리고 다시 묶는다.
  - 실행 파일에는 가져오기 worker처럼 `scripts/package.ts`가 한 파일(`redact-worker.mjs`, 약 780KB)로 묶어 넣는다.
- 가져오기가 프로젝트를 등록해도 사이드바는 새로 고칠 때까지 옛 목록이었다(데모 녹화 중 발견). 설정 창을 닫을 때 프로젝트와 지금 프로젝트의 대화 목록을 다시 불러온다.

### 기억 범위 (2026-10-14)

- 설정 → 기억 → "기억 범위"에 두 스위치를 둔다. 둘 다 처음에는 꺼져 있고 `config.json`에 저장한다.
- "다른 프로젝트 기억도 찾기"(`crossProjectRecall`): 켜야 기억 도구와 압축 뒤 retrieval appendix가 다른 프로젝트를 찾는다. 켜도 사이드바에서 다른 프로젝트 검색을 막은 프로젝트는 제외한다. 끄면 지금 프로젝트만 찾는다. 다른 프로젝트 기억이 노이즈나 프라이버시 문제가 될 수 있어서 기본을 껐다.
- "외부 에이전트에 기억 보내기"(`externalAgentMemory`): 켜야 외부 ACP 에이전트와의 직접 대화에서 관련 기억 최대 5개를 메시지 앞에 붙인다. 외부 프로세스로 나가는 내용이라 동의를 설정에서 받는다. ACP에는 클라이언트가 에이전트에게 동의를 묻는 표준 흐름이 없어서, 대화마다 묻는 대신 이 스위치 하나로 정했다.
- 설정을 읽지 못하면 둘 다 꺼진 것으로 다룬다.

### 외부 ACP 에이전트 재연결 대기 (2026-09-30)

- 연결이 끊겼을 때 자동 재연결 간격을 500ms에서 100ms로 줄인다. 연속 두 번 실패하면 멈추고 진행 중이던 요청을 다시 보내지 않는 규칙은 유지한다.

### 셸 취소 후 파이프 정리 (2026-09-30)

- 제한 시간이나 취소로 셸 리더가 끝났다면 남은 프로세스 그룹을 즉시 강제 종료하고, 그래도 닫히지 않는 출력 파이프는 100ms 뒤 버린다. 리더가 종료하지 않으면 기존 3초의 정상 종료 유예를 유지한다. 분리된 자식이 파이프를 붙잡은 사례에서 완료 보고가 약 4초에서 0.6초로 줄었다.

### 백그라운드 실행의 Effect 수명과 종료 처리 (2026-10-04)

- `BackgroundTasks.start`는 Promise 콜백 대신 환경이 제공된 Effect 작업을 받는다. 셸·ACP Promise는 전용 SDK 연결 경계에서 Effect로 변환한다. 그 연결의 취소 finalizer는 원본 작업의 종료를 기다리며, 내부 실행은 Fiber/interruption으로 관리한다.
- 부모 취소 신호도 Effect interruption으로 변환한다. 작업의 `Exit`에 따라 완료·실패·취소를 한 번 기록하고 작업 finalizer가 끝난 뒤 종료 상태와 알림을 전달한다. 접수 기록과 fiber 등록은 짧은 중단 불가능 구간으로 묶고 동시 동일 호출은 직렬화하여 중복 실행을 막는다.
- 실행 오류, 결과 저장·디코딩 오류, Work Trace 오류와 접근 거부를 typed error로 분리한다. 결과 저장 실패를 실행 실패로 다시 저장하지 않는다. 저장 실패 시 Work Trace에 실패 원인 `ResultStorageFailed`를 남기고(2026-10-21부터 typed failure) 결과 조회에는 사용 불가·재실행 주의 상태를 전달한다. Work Trace 종료 기록 자체도 실패하면 성공 알림을 내보내지 않고 운영 오류를 기록한다.

### 병렬 위임과 백그라운드 도구 실행 (2026-10-04)

- 메인은 독립 작업·세션 Goal/Plan·통합·최종 검증을 소유한다. 자식은 배정된 작업만 수행하며 세션 워크플로·메모리 승격·외부 재위임 도구를 받지 않는다. 부모 워크플로와 자동 후속 턴 문맥도 자식 프롬프트에서 제외한다. 위임에는 선택적인 담당 영역과 완료 기준을 전달한다.
- 여러 자식 보고서는 `get_subagent_reports`로 병렬 조회한다. 검토 여부는 그 부모 run 안에서만 기억한다(2026-10-21부터 검토 이력을 저장하지 않는다). 조회와 채택은 분리하며 최종 답변의 근거는 기존 `adopt_subagent_reports`로 기록한다. 자식의 큰 현재 도구 출력은 원본을 보관하고 미리보기와 페이지 조회 참조를 전달한다.
- 메인의 `run_shell`과 `delegate_to_agent`는 기본 1초까지만 완료를 기다린다. 오래 걸리면 Work Trace task/attempt 접수를 반환하고 실행을 계속한다. `yieldMs: 0`은 즉시 반환하며, 빠르게 끝나면 기존 형태의 결과를 반환한다. 승인 정책·명령 타임아웃·ACP 직렬화는 유지한다. 자식 셸은 기존 동기 실행을 유지한다.
- 완료는 기존 운영 알림과 idle 후속 턴으로 전달한다. `get_background_result`는 해당 세션의 삭제되지 않은 결과를 4000자 페이지로 제공한다. 요청·결과는 비밀정보를 제거한 뒤 저장한다. 세션/작업 취소와 삭제는 실행 정리를 기다리며 저장 결과도 삭제한다. 같은 run/tool-call 재전송은 실행을 반복하지 않는다. 재시작 시 미완료 작업은 interrupted로 남기며 자동 재실행하지 않는다.
- 실제 모델 평가는 임시 프로젝트와 현재 선택된 OpenAI 계정·모델로 지침만 비교한다. 요청 횟수와 입력 추정 예산을 제한하며 사용자 설정은 바꾸지 않는다. 2026-10-04 `gpt-6-sol`/medium 1회씩에서 두 지침 모두 자식 실행 중 부모의 파일 읽기·보고서 검토·정답 반환을 확인했다. 실행 시간은 약 52.8초/49.8초, 응답은 각 9회였지만 표본 하나이며 구 런타임 대비 속도·비용 개선의 증거로 사용하지 않는다.
- MCP 지연 스키마 탐색은 이번 변경에서 적용하지 않는다. 설치된 SDK의 discovery 도구가 승인·native owner·복구 경계를 통과하는 검증을 먼저 마련해야 한다. MCP/외부 위임의 승인 안내는 실제 프로젝트 모드에 맞춘다.

### 서브에이전트 실행 중 메인 작업 지속 (2026-10-04)

- 메인 에이전트는 위임 전에 자신이 수행할 독립 작업을 남겨 두고, 서브에이전트와 파일·영역 소유권을 나눈다. 위임 직후 자신의 작업을 수행하며 완료 여부를 반복 조회하지 않는다.
- `wait_subagents`의 기본 `timeoutMs`는 0이다. 현재 상태를 즉시 반환하고 미완료이면 `pending`과 독립 작업을 계속하라는 안내를 반환한다. 이미 완료된 시도는 타이머 없이 `completed`로 반환한다.
- 양수 timeout은 메인 모델 진행을 멈추므로 독립 작업이 모두 끝나고 다음 단계에 서브에이전트 결과가 필요한 경우에만 사용한다. 명시적 대기의 any/all·제한 시간·취소 동작은 유지한다.
- 기존 완료 알림을 다음 모델 단계 또는 유휴 상태의 자동 후속 실행에 전달한다. 대기와 알림은 보고서 검토를 대신하지 않으며 결과 사용 전 `get_subagent_report` 조회와 채택 절차를 유지한다.

### 셸 도구의 실행 설명과 스킬 목록 전달 (2026-10-05)

- 일반 채팅뿐 아니라 Goal/Plan/Execute/Verify 등 워크플로 단계에서도 현재 사용 가능한 스킬 목록과 `read_skill` 안내를 메인 모델에 전달한다. 각 단계의 도구·권한 제한은 그대로 적용한다.
- `run_shell` 설명은 유한한 비대화형 셸 스크립트 실행, 작업 디렉터리, 결과·종료 상태와 실행 제한을 설명한다. 빌드·테스트·git 등의 사용 사례를 강조하거나 다른 탐색 도구·스킬을 권하지 않는다. 일반 지침에 추가했던 특정 도구 우선 선택 안내도 제거한다.
- 실행 중 응답은 성공 증명이 아니며 `get_background_result`로 최종 결과를 조회한다는 계약은 유지한다. 백그라운드 실행과 `yieldMs` 기본 대기 시간은 변경하지 않는다.

### 첨부파일 변환의 서비스 수명 (2026-10-07)

- 첨부파일의 선행 모델 이미지 변환은 Attachments 서비스 Scope에 연결한 Fiber가 소유한다. 같은 콘텐츠 해시의 진행 중 변환을 공유하고, 완료되면 추적 항목을 제거한다.
- Sharp와 원자적 파일 게시를 수행하는 네이티브 Promise는 중간 취소 대신 완료를 기다린다. 런타임 종료는 해당 작업이 정리된 뒤 반환하며, 파일 I/O를 수행하는 작업이 저장소 삭제 뒤에 남지 않게 한다.
- 파일 fixture는 FileSystem·Path 서비스를 테스트 Scope에 제공한다. 마이그레이션 검증의 실제 SQLite 연결과 재열기 계약은 유지하고, 연결 종료가 임시 디렉터리 제거보다 먼저 이루어지게 한다.
- 테스트 임베더의 SHA-256 계산은 Effect Crypto를 사용하되 기존 문자 분할·UTF-8·정규화 결과와 동기 fixture API를 보존한다. NodeCrypto의 자원이 없는 Layer와 동기 digest 계약을 확인하고, 동기 실행은 SQLite 등 네이티브 fixture 진입점에만 둔다. 일반 임베더 호출은 Effect 안에서 직접 계산하고 실패를 EmbeddingError로 전달한다.

### 저장된 도구 결과와 파일 도구의 범위 I/O (2026-10-10)

- `read_tool_result`는 프로젝트·세션·종류 조건을 SQLite 범위 조회에 포함한다. UTF-16 페이지 계약을 유지하기 위해 UTF-8 바이트/UTF-16 오프셋 체크포인트만 캐시하며, 새 결과는 저장 시 인덱싱한다. 기존 결과는 최초 조회 시 취소 가능한 순차 스캔으로 인덱싱한다. 비밀 재정리는 캐시와 진행 중인 스캔을 무효화한다. SQLite 내부의 전체 레코드 로딩까지 제거했다고 주장하지 않는다.
- `read_file`과 `read_outside_file`은 전체 해시·UTF-8 검증을 최초에 순차 스캔하고, 이후 페이지는 실제 바이트 범위만 읽는다. 캐시에는 파일 stat과 해시·줄 바이트 오프셋만 남긴다. 2 MiB 제한, CRLF, 긴 줄의 명시적 축약, 기존 줄 번호·sha256 계약을 유지한다.
- 일반 파일 검색은 범위 페이지를 순차 처리한다. 여러 줄 쿼리와 긴 줄은 정확성을 위해 제한된 전체 파일 경로를 유지하고, 선행 읽기는 4개로 제한한다. 목록은 정렬된 고정 스냅샷이므로 전체 경로 목록은 유지하되 디렉터리 엔트리를 스트리밍하고 자식 탐색 전에 핸들을 닫는다.
- SDK 취소 신호를 Effect 실행에 전달한다. 파일의 취소 불가능한 단일 native read가 끝난 뒤 Scope가 close하며, Git 프로세스의 종료도 기다린다. interruption은 I/O 오류로 변환하지 않는다. 설계·측정·검증의 제한은 [I/O 범위 읽기 측정](io-range-performance.md)에 기록한다.

### Background 결과 조회의 확정된 읽기 실패 (2026-10-11)

- `get_background_result`는 저장된 task와 결과만 조회하므로 읽기 도구 목록에 포함한다. 없는 task나 결과 조회 오류는 owner가 확정된 실패 결과로 SDK에 전달하며, RPC 성공과 도구 성공을 구분한다. 실패 결과를 성공한 도구나 완료 근거로 기록하지 않는다.
- `cancel_background_task`는 같은 목록에 넣지 않는다. 쓰기 도구의 예외·worker 종료에 대한 uncertain 기록과 재실행 차단을 유지한다. 이번 변경은 기존 uncertain 기록을 수정하거나 자동 복구하지 않는다.

### 검증된 background 읽기 실패의 명시적 복구 (2026-10-11)

- (2026-10-27 대체) operator API를 지웠다. 새 receipt는 만들지 않는다. 0.0.17이 만든 receipt는 입장 검사가 계속 인정한다(`workflow/read-recoveries.ts`). "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)".

- 현재 Goal의 terminal 실패 run에서 마지막 `get_background_result` 하나만 uncertain인 경우, 직전 승인·binding·durable Failure와 다른 미완료 작업의 부재를 검증한 operator API가 별도 불변 receipt를 남긴다. schema 49는 원본 failed/uncertain/Failure를 보존하며 성공·완료 근거를 위조하지 않는다.
- 새 run의 입장 검사와 owner effect fence는 receipt를 원본과 대조하여 해당 과거 run만 제외한다. 원래 run ID 재입장과 그 run의 새 read/write RPC 예약은 계속 거부한다. 다른 pending/uncertain, stale preview, 변경된 원본과 새로운 Goal의 별도 보호는 유지한다.
- API는 fresh assessment digest·no-replay 확인·운영자가 복원 검증한 일관된 백업 식별자·세션 lease/cross-site 검사를 요구한다. 백업 확인은 operator assertion이며 API의 파일 검증이 아니다. 모델 도구로 제공하거나 메시지/agent 실행을 자동 요청하지 않는다. 실제 적용은 충분한 백업 공간과 복원 검증, 공유 서버 재시작/receipt 적용 승인을 확보한 뒤 진행한다.

### 최소 읽기 복구와 DB 단일 기준 (2026-10-11)

- (2026-10-27 대체) 읽기 복구 부분은 위 항목처럼 operator API와 함께 없어졌다. DB 단일 기준 부분은 그대로다.

- 한 건의 append-only 읽기 복구에는 원본 관련 레코드의 일관된 snapshot을 격리 DB에서 복원 검증하고 불변 revoke event로 차단을 되돌릴 수 있으면 `operator_verified_original_records`를 허용한다. 전체 DB backup만을 요구하는 앞선 판단을 수정한다. 실제 backup 검증은 operator 책임이며 전체 DB 복원 가능성을 보장하지 않는다.
- 이미 실제 저장소에 적용된 schema 49를 유지하며 추가 version을 만들지 않는다. 실패 run·uncertain RPC·durable Failure는 수정하지 않고 새 run만 허용한다. 같은 binding 검사 함수의 preview로 admission을 확인하며 메시지·모델 호출·재생은 하지 않는다.
- DB의 `user_version`과 실제 column 계약이 실행 경계의 기준이다. app만 단일 `BEGIN IMMEDIATE`에서 lock 뒤 버전을 다시 읽고 pending migrations 전체를 atomic commit한다. worker/native reader는 실제 DB를 먼저 검증하고 mismatch 때 초기화·실행 전에 거부한다. 기존 generation/content hash 검증은 유지한다.
- 기존 failed/blocked task에 active attempt가 없으면 실행 중 작업으로 보지 않는다. active attempt 또는 queued/running/waiting/resuming 작업, 다른 불확실한 쓰기는 복구를 계속 차단한다.
- 이 변경은 아직 정식 릴리스에 포함되지 않았으므로 canary 사이의 호환과 구 release로의 downgrade 설치를 완료 조건으로 요구하지 않는다(기준은 "하위호환 기준" 2026-10-12). 데이터 보존·중간 실패 rollback·동시 시작 검증은 유지한다. Windows packaging은 CI에서 검증한다.

### Subagent 보고서 조회의 확정된 읽기 실패 (2026-10-11)

- `get_subagent_report`와 `get_subagent_reports`는 보고서 조회와 run-local 결과 캐시만 수행하므로 읽기 도구로 분류한다. 영구 returned/reviewed·adoption은 별도 middleware/도구의 쓰기 경계에 남긴다. 없는 task/attempt의 확정된 오류는 failed SDK tool outcome으로 전달하고 RPC를 정상 settle하며 도구 성공·완료 근거로 만들지 않는다.
- 명시적 background retrieval 복구는 이 두 보고서 조회의 UUID task/attempt와 인접한 승인 이름·모든 args를 재검증한다. 기존 schema 49와 policy 식별자를 유지한다. 다른 도구나 middleware의 uncertain을 포괄적으로 해제하지 않는다. 새 실패의 실제 적용은 사용자 요청으로 서버가 종료되어 대기 중이며 source의 readonly eligibility와 구분한다.

### 명시적 기본 도구 effect 분류 (2026-10-11)

- 기본 도구의 read/effectful 계약을 단일 분류표로 관리하고 source 등록 완전성 검증을 추가한다. 새 literal 등록 이름과 검토되지 않은 등록 문법은 검증에서 실패한다. Unknown/custom/MCP는 effectful 기본값을 유지하며 read/get 접두사로 추론하지 않는다.
- find_memory의 promoted-memory 조회 이력 INSERT와 Kagi의 외부 과금 호출은 순수 read에서 제외한다. wait_subagents 및 bound report evidence 조회는 ack/consumption·영구 쓰기가 없어 read로 분류한다. cancelled/interrupted 처리와 RPC side-effect reservation, 실패한 쓰기의 uncertain 보호는 유지한다.

### 가려진 값 주변 편집 (2026-10-12)

- 모델은 파일의 비밀을 `[redacted:<종류>]`로 읽는다. `edit_file`의 `oldText`에 자리표시자가 있으면, 서버가 현재 파일을 같은 탐지기로 다시 가린 보기에서 `oldText`를 찾고, 결과를 쓸 때 가려진 값을 원래 값으로 되돌린다. 바꾸는 범위 밖의 값은 그대로이고, `newText`의 자리표시자는 바꾸는 범위에 있던 같은 종류의 값을 순서대로 하나씩 가져간다. 가져갈 값이 없는 자리표시자는 쓴 그대로 남고, `newText`에서 빠진 값은 지워진다(그 줄을 지우는 편집).
- `oldText`가 자리표시자 중간에서 시작하거나 끝나면 `hidden_value_split`으로 거절한다. 일치 횟수와 `replaceAll`, sha256 확인 규칙은 원래와 같다.
- `write_file`로 기존 파일을 덮어쓸 때 내용에 자리표시자가 있으면, 파일 전체를 바꾸는 범위로 보고 같은 방식으로 값을 되돌린다. 전에는 가린 채 읽은 내용을 그대로 다시 쓰면 비밀이 자리표시자 글자로 바뀌어 사라졌다.
- 값은 모델, 기록, 기억을 거치지 않는다. 자리표시자에 값을 식별하는 지문(HMAC 등)은 붙이지 않는다. 지문을 쓰려면 설치별 키를 worker들과 나눠야 하고, 편집은 현재 파일만 다시 가리면 충분하다. 모델이 새 비밀을 써 넣는 것은 여전히 할 수 없다.

### 문제 제보의 사용자 모델 진단 (2026-10-12)

- 제보 진단은 사용자가 누를 때만 `POST /api/reports/diagnosis`로 사용자가 선택한 모델에 한 번 요청한다. 보내는 내용은 사용자가 작성한 설명과 포함·편집한 증거뿐이다. 응답은 `관측`(포함된 증거 ID를 인용)과 `가설`로 나누고, 인용이 없거나 없는 ID만 인용한 관측은 가설로 옮긴다. 사용자는 항목을 편집·삭제하고 포함 여부를 정한다. 모델 사용 불가(503)·호출 실패(502)·형식 오류(422)는 typed reason과 상태 코드로 구분하고, 브라우저는 거절 본문을 읽지 않는다. 제보문에는 실패 사실만 적어 최소 문안을 유지한다.

### 문제 제보의 Discord 웹훅 전송 (2026-10-12)

- 앞선 "앱은 게시하거나 웹훅을 저장하지 않는다" 결정을 대체한다. 사용자가 개발자에게 받은 Discord 웹훅 주소를 제보 페이지에서 설정하면, 검토한 최종 문안을 사용자가 누를 때만 `POST /api/reports/delivery`로 보낸다. 주소는 코드에 넣지 않고 OS 키체인(`report-discord-webhook`)에만 저장하며 브라우저에는 웹훅 ID 끝 4자리만 보인다. 개발자 개인 Discord 로그인·봇 토큰은 쓰지 않는다.
- `wait=true`로 메시지 ID를 받아야 성공으로 본다. 멘션은 모두 막고(`allowed_mentions.parse = []`), 전체 문안은 텍스트 첨부로 보낸다. 오류는 reason·상태 코드만 남기고 URL·응답 본문·tracing span을 남기지 않는다.
- 중복은 문안 해시로 서버 프로세스 메모리에서 원자적으로 막는다(`in_progress`·`duplicate`·`uncertain_duplicate`). DB 스키마 버전을 올리지 않기 위해 영속하지 않으며 재시작하면 잊는다. 확인되지 않은 전송은 사용자가 채널을 확인하고 다시 보내기를 눌러야만 재전송한다. 짧은 429(5초 이하)만 최대 2번 자동으로 기다리고, 401·403·404는 재시도하지 않는다. 실패해도 복사·텍스트 파일 저장은 남는다. Discord 제약의 근거는 [제보 문서](./reporting.md#discord-웹훅-제약-d1)에 둔다.

### 개발자 웹훅은 서버 설정에서만 읽음 (2026-10-12)

- 위 결정의 사용자 설정·키체인 저장을 대체한다. 목표의 "개발자 Discord 웹훅"은 개발자가 정하는 값이므로, 서버가 시작할 때 서버 설정 `DISCORD_WEBHOOK_URL`을 Effect `Config.Redacted`로 한 번 읽는 것이 유일한 출처다. 개발 실행에서는 React Router Vite 플러그인이 `apps/agent`의 env 파일을 `process.env`로 올리고, 기본 `ConfigProvider`가 그 값을 읽는다. 값을 바꾸려면 서버를 다시 시작한다.
- 키체인 경로는 두 출처의 우선순위·화면 상태를 늘리므로 남기지 않았다. 제보 페이지의 주소 입력·제거와 `configure`/`remove` 요청, `report-discord-webhook` 비밀 이름을 지웠다. 이전 개발 빌드가 키체인에 남긴 항목은 더 이상 읽지 않는다. 이 기능은 아직 GitHub 릴리스에 포함되지 않았으므로 하위호환 대상이 아니다.
- 비밀 취급: 값은 서버 안에서 `Redacted`로만 다니고 Discord 요청을 만들 때만 풀린다. 브라우저에는 설정 여부와 웹훅 ID 끝 4자리만 간다. 키가 없으면 `not_configured`(409), 값이 Discord 실행 웹훅 형식이 아니면 `invalid_webhook_url`(503, 서버 설정 문제)이며 오류·로그에 값은 담지 않는다.
- 패키징된 실행 파일은 env 파일을 읽지 않는다. 배포본에 개발자 웹훅을 넣는 방법(빌드 시 주입 등)은 별도 결정이 필요하며, 그전까지 배포본은 `not_configured`로 복사·저장만 제공한다. (아래 "배포본의 개발자 웹훅은 빌드 때 넣음"으로 결정됨)

### 배포본의 개발자 웹훅은 빌드 때 넣음 (2026-10-12)

- 사용자 결정: 패키징된 앱은 빌드 때 `DISCORD_WEBHOOK_URL`을 받는다. `vp run package`가 빌드 환경의 값을 `Config.Redacted`로 읽어 SEA asset(`release/server-config.json`)으로 넣고, 서버는 시작할 때 그 asset을 Schema로 읽어 agent runtime에 `ConfigProvider.layerAdd`(실행 환경 우선, 빌드 값은 대체)로 붙인다. 서버의 기존 `Config.Redacted` 조회와 typed reason(`not_configured`·`invalid_webhook_url`)은 바뀌지 않는다. 값은 클라이언트 번들에 넣지 않는다(Vite `define`·`VITE_` 변수를 쓰지 않는 이유).
- GitHub Actions secret `DISCORD_WEBHOOK_URL`은 사용자가 직접 등록하고, 릴리스 워크플로는 실행 파일 빌드 단계의 env로만 넘긴다. 값은 로그·문서·asset 디코딩 오류(`BuildConfigInvalid`, 내용 없음)에 남기지 않는다.
- 감수한 위험: 실행 파일을 가진 누구나 웹훅 URL을 꺼낼 수 있어 개발자 채널 스팸이나 웹훅 수정·삭제에 악용될 수 있다. 남용되면 웹훅을 지우고 새로 만든 뒤 secret을 바꿔 다시 릴리스한다(이전 배포본은 `webhook_rejected`). 자세한 내용은 [제보 문서](./reporting.md#배포본의-개발자-웹훅-2026-10-12).

### `run_shell`을 셸 스킬로 바꿈 (2026-10-14)

- 사용자 결정: `run_shell`을 없앤다. 호스트 명령은 프로젝트 셸 스킬로만 실행한다. 목적은 막연한 grep·rg·ls 같은 호출과 넘치는 출력을 없애고, 명령을 작업 목적에 맞춘 재사용 단위로 남기는 것이다. 위 "셸 도구의 실행 설명과 스킬 목록 전달"(2026-10-05)의 `run_shell` 설명 항목, R05 보류 항목, 저장소 폴더를 run_shell로 다루라는 안내는 이 결정으로 대체한다.
- 셸 스킬은 표준 skill 폴더다. `.agents/skills/<name>/SKILL.md`(name, description, 사용법)와 `scripts/run.sh`. 기존 skill 목록과 `read_skill`, 다른 에이전트가 그대로 읽는다. 별도 의미 매칭은 두지 않고 모델이 목록의 description을 보고 고른다.
- 도구 두 개:
  - `save_shell_skill(name, description, script, usage?)`: 만들거나 같은 이름의 셸 스킬을 바꾼다. 기존 `run_shell` 자리의 승인 대상이다(ask는 TanStack 승인, auto는 검토, full은 바로). 승인 카드는 스크립트 전문을 보여 준다. `scripts/run.sh`가 없는 일반 skill 이름은 덮어쓰지 않는다.
  - `run_skill(name, args?, workdir?, timeoutSeconds?, yieldMs?)`: 호출마다 묻지 않는다. 지금 스크립트의 sha256이 그 프로젝트에서 저장 때 승인된 값(`shell_skill_approvals`)일 때만 실행한다. 파일 도구 편집은 승인이 없으므로, 내용이 바뀌면 `not_approved`로 거절하고 다시 저장(다시 승인)하게 한다. full 모드는 확인 없이 실행하고 승인도 기록하지 않아서, 모드를 낮추면 다시 묻는다.
- 실행은 확인한 스크립트 텍스트를 `/bin/sh -c`에 그대로 넘기고 인자는 따옴표로 감싼 `$1…`로만 전달한다. 확인 뒤 파일이 바뀌어도 실행 내용은 바뀌지 않고, 인자는 셸이 해석하지 않는다. 결과 형태(상태, 종료 코드, 출력 앞뒤 보존, 백그라운드 전환, 실패 기록)는 `run_shell`과 같다.
- 내장 도구와 겹치는 스킬은 저장을 거절한다(`builtin_overlap`). 각 단계의 첫 프로그램이 모두 ls·find·cat·head·tail·sed·awk·grep·rg·touch·tee·rm 같은 내장 도구 대상이면 거절하고 대신 쓸 도구를 알려 준다. `pnpm test | tail -50`처럼 다른 프로그램 뒤 필터로 쓰는 것은 허용한다. cd·export·echo 같은 준비 단계는 세지 않는다.
- 감수한 위험: 승인한 스크립트는 이후 인자만 바꿔 묻지 않고 실행된다. 승인 카드와 auto 검토 지침에 이를 적고, 검토는 인자가 위험한 명령으로 이어질 수 있으면 ask한다. 자동 허용 빠른 경로는 모든 줄이 일상 패키지·git 명령이고 `$` 확장이 없을 때만 쓴다.
- Verify 단계는 두 셸 스킬 도구를 받는다. 셸 스킬 저장은 검증 도구 준비로 보고 Verify의 파일 수정 금지에서 뺀다.
- 기존 대화의 `run_shell` 호출은 이름 표시와 결과 미리보기만 유지한다.
- 셸 스킬 작성 지침(2026-10-14, 사용자 결정): 내장 skill `shell-skill-writing`을 두고, `save_shell_skill` 설명이 대화에서 처음 저장하기 전에 읽으라고 안내한다. Anthropic skill-creator(Apache 2.0)에서 셸 스킬에 맞는 원칙만 추렸다. description에 무엇과 언제를 함께 적기, 반복 작업을 스크립트로 묶기, 이유를 설명하는 명령형, 놀랄 동작 없기, 출력은 작업에 필요한 만큼. skill-creator 원문은 넣지 않았다. 인터뷰·평가·서브에이전트 비교·Python 스크립트·`claude -p` 설명 최적화로 이어지는 범용 skill 제작 과정이라 작업 중 만드는 작은 셸 스킬과 맞지 않고, 원문(약 33KB)을 저장할 때마다 읽으면 낭비를 줄인다는 목적과 반대가 된다. 출처와 변경 사항은 SKILL.md 주석에, 라이선스 사본은 같은 폴더의 `LICENSE.txt`에 둔다.

### 셸 스킬 샌드박스 (#22, 2026-10-14)

- (2026-12-06 대체) 이 샌드박스는 걷어냈다. "호스트 명령은 샌드박스 없이 돌리고 스캔으로 가른다 (2026-12-06)"를 본다.

- 설계 문서: [shell-skill-sandbox.md](./shell-skill-sandbox.md).
- 셸 스킬 스크립트는 OS 샌드박스 안에서 실행한다. 이 절은 위 절의 "실행은 호스트에서"와 아래 UI 절의 "셸 격리는 #22로 미룬다"를 대체한다.
- 참고한 사례:
  - Claude Code: `@anthropic-ai/sandbox-runtime`(srt, Apache 2.0)으로 파일·네트워크를 막고, 새 도메인은 실행 중에 묻는다.
  - Codex CLI: workspace-write 샌드박스에서 네트워크를 기본으로 끄고, 벗어날 때는 이유를 붙여 승인받는다.
  - Codex 클라우드: 도메인 허용 목록 프리셋을 둔다.
  - Gemini CLI: Seatbelt 프로필을 고른다.
- 사용자 지적: "네트워크 필요" 같은 표시만으로는 무심코 승인하기 쉽다. 그래서 네트워크는 표시가 아니라 스킬마다 정확한 호스트 목록으로 받는다.
  - `save_shell_skill`에 `network`(호스트, `*.` 와일드카드, `:port`)를 추가했다. 저장할 때 `scripts/run.sh` 첫 줄 `# run_skill network: …`에 쓴다.
  - 호스트 목록은 승인 대상 텍스트의 일부다. 따라서 스크립트와 같은 sha256으로 함께 승인되고, 파일을 고쳐 호스트를 늘리면 `not_approved`가 된다. 이 줄을 스크립트 본문에 직접 쓰면 거절한다(`network_line`).
  - 승인 카드는 호스트를 하나씩 보여 준다. 와일드카드와 `localhost`에는 의미를 덧붙인다.
  - auto 검토는 호스트가 있으면 자동 허용 빠른 경로를 쓰지 않는다. 검토 지침에는 작업과 무관한 호스트, 업로드형 서비스, 넓은 와일드카드, localhost면 ask하라고 적었다.
- 실행 중에 묻지 않는다. 목록 밖 호스트는 막고, 무엇을 막았는지 stderr의 `<sandbox_violations>`로 모델에게 보여 준다.
  - 모델은 필요할 때만 호스트를 더해 다시 저장(재승인)한다. Codex의 승인 요청 방식을 스킬 승인에 합친 것이다.
  - Claude Code처럼 실행 중에 묻지 않은 이유가 둘 있다.
    - srt의 묻기 콜백은 프로세스에 하나뿐이고 어떤 실행의 요청인지 알려 주지 않는다. 여러 세션이 동시에 도는 이 앱에서는 요청한 실행을 특정할 수 없다.
    - 묻는 동안 패키지 설치 같은 연결이 시간 초과로 끊긴다.
- 구현:
  - srt 0.0.79를 고정해 쓴다. 연구 미리보기라 설정 형식이 바뀔 수 있다.
  - srt는 정책·필터 프록시·위반 기록을 모듈마다 하나씩 가진다. 그래서 실행마다 worker thread(`sandbox-worker`)를 하나씩 띄워 허용 목록을 분리한다.
  - srt는 소켓 이름을 pid로 짓는다. 그래서 worker마다 TMPDIR을 따로 준다.
  - 명령은 기존 `runCommand`가 실행한다. 프로세스 트리 종료, 출력 보존, 백그라운드 전환은 그대로다. worker는 명령이 끝날 때까지 프록시를 유지하고, 끝나면 위반을 붙인 stderr를 돌려준 뒤 종료된다.
  - srt는 옆 폴더의 보조 바이너리를 찾아야 해서 번들하지 않는다. 런타임 패키지(`requireRuntime`)로 싣는다.
- 정책:
  - 쓰기: 프로젝트, `/tmp`, 시스템 임시 폴더, 패키지·툴체인 캐시(`~/.npm`, `~/.cache`, `~/Library/Caches`, pnpm, cargo, go, gradle, m2, `~/.vite-plus` 등)만 허용한다. 프로젝트의 `.agents/skills`는 막는다. 스킬은 `save_shell_skill`로만 바뀐다. 셸 설정과 `.git/hooks`·`.git/config`는 srt가 기본으로 막는다.
  - 읽기: 전체를 허용하되, 알려진 자격증명 저장소(`~/.ssh`, `~/.aws`, `~/.npmrc`, `~/.git-credentials`, gh·gcloud, 에이전트 로그인, 키체인, 브라우저 프로필 등)와 앱 저장소 폴더는 막는다. 앱 저장소 파일을 셸 스킬로 고치라는 안내는 없앴다.
  - 네트워크: 스킬의 호스트만 허용한다. 루프백 포트는 `localhost`를 적었을 때만 바인딩·접속을 허용한다. 이 앱 서버를 포함한 모든 로컬 서비스에 닿기 때문이다. ssh로 하는 git은 지나가지 못하므로 https remote를 쓴다.
- 권한 모드는 샌드박스를 풀지 않는다. 경로·자격증명 규칙을 모드가 풀지 않는다는 기존 원칙과 같다.
- 샌드박스를 쓸 수 없는 환경에서는 ask·auto 모드가 실행을 거절한다(`sandbox_unavailable`). 해당 환경은 macOS·Linux 외 OS와, bubblewrap·socat이 없는 Linux다. full 모드는 승인 없는 스크립트도 이미 실행하므로 샌드박스 없이 실행한다.
- 감수한 한계:
  - 읽기는 거부 목록 방식이라, 목록에 없는 비밀 파일은 읽힌다. 홈 전체를 막고 허용 목록으로 여는 방식은 툴체인 위치마다 깨져서 쓰지 않는다.
  - 프로젝트의 `.env`는 테스트·실행에 필요해 읽기를 막지 않는다.
  - 허용한 호스트로의 업로드는 막지 못한다(srt 문서의 도메인 단위 한계).
  - 캐시 쓰기는 캐시 오염 경로가 될 수 있다.

### Codex 압축 rollout 이관 (2026-10-16)

- Codex 0.162는 `legacy_to_paginated_v1` 마이그레이션에서 더 쓰지 않는 rollout을 zstd로 압축한다(`rollout-*.jsonl.zst`). 이 기기에서 `~/.codex/sessions`의 151개 중 117개가 압축됐고, `.jsonl`만 찾던 이관은 이 기록을 건너뛰었다. 줄 형식(`session_meta`, `response_item`, 최상위 `ordinal`)은 그대로다.
- `.jsonl.zst`도 Codex 기록으로 찾고, 대화 id는 압축 전과 같이 파일 이름의 uuid다. 그래서 `imported_sessions`가 같은 세션을 다시 잡고, `imported_nodes`(출처 + `<id>:<ordinal>`)가 이미 옮긴 줄을 막는다.
- 압축 파일은 이어 쓰이지 않으므로 통째로 풀어서 읽는다(Node `zlib.zstdDecompress`, Effect에는 zstd codec이 없음). 커서의 byte offset은 압축을 푼 바이트 기준이다. `size`·`mtime` 비교는 압축 파일 그대로 한다. 해제 실패는 `TranscriptDecompressFailed`로 그 기록의 실패로만 남는다.
- `~/.codex/archived_sessions`도 읽는다(출처 경로는 `~/.codex`). Codex는 대화를 보관하면 rollout을 그 폴더로 옮기고 압축한다. 대화 id가 그대로라 이미 옮긴 세션에 이어지고, 처음 옮긴 대화는 보관 상태 그대로 가져온다.
  - 보관된 파일이 처음 세션에 들어갈 때 한 번만 세션을 보관한다(그 경로의 커서가 없거나 건너뛴 기록이었을 때). 그 뒤 이 앱에서 보관을 풀면 다음 회차가 다시 보관하지 않는다. Codex에서 보관을 풀어도 이 앱의 세션을 되돌리지 않는다. 사용자가 이 앱에서 보관한 세션과 구분할 기록이 없기 때문이다.
- 10/14 마이그레이션은 일부 최근 대화를 새 uuid의 rollout으로 다시 썼다. 이 기기에서 이관 커서 168개를 확인하니 사라진 파일이 없었다(그대로 34, `.zst` 117, 보관 17). 새 uuid 대화가 옛 id로 옮겨진 적이 없어서 합칠 중복도 없었다. 그래서 내용 비교로 세션을 합치는 규칙은 두지 않는다.

### worktree 대화를 저장소 프로젝트에 넣기 (2026-10-17)

- 에이전트는 git worktree(Orca, Conductor, `claude --worktree`, Codex)에서 일한다. 기록의 `cwd`를 그대로 등록하면 worktree마다 프로젝트가 생기고, merge 뒤 worktree가 지워지면 그 대화는 갈 곳을 잃었다. 이 기기에서 worktree 프로젝트가 13개였다.
- 어디에 넣을지는 git이나 기록의 git 정보로 증명될 때만 바꾼다. 이름이 닮은 것만으로는 합치지 않는다. 잘못 합친 대화보다 따로 남은 대화가 고치기 쉽기 때문이다. 순서(`imports/checkouts.ts`):
  1. 폴더가 있고 linked worktree면(`--git-dir` ≠ `--git-common-dir`) 원래 checkout의 같은 위치로 옮긴다.
  2. 그 밖에 있는 폴더는 그대로 둔다(지금까지와 같다).
  3. 지워진 폴더는 기록의 git 정보로 찾는다. Codex `session_meta.git`의 `repository_url`이 등록된 저장소의 `origin`과 하나만 맞으면 그 저장소다. remote가 없거나 둘 이상이면 `commit_hash`를 가진 저장소가 하나뿐일 때 그 저장소다. Claude Code는 브랜치만 남기는데 merge 뒤 브랜치가 지워져서 쓰지 않는다.
  4. 지워진 폴더가 등록된 저장소의 worktree 상위 폴더(`git worktree list`의 각 worktree 부모, 예: `~/orca/workspaces/<repo>`) 아래면 그 저장소다. 저장소 checkout 자체가 들어 있는 상위 폴더는 쓰지 않는다. checkout 옆에 worktree를 만드는 구성에서 `~/code` 전체가 한 저장소로 묶이기 때문이다. 후보가 둘 이상이어도 쓰지 않는다.
  5. 어느 것도 아니면 `cwd` 그대로다.
- 한계: 4번은 지금 살아 있는 worktree가 하나라도 있어야 그 상위 폴더를 안다. 이 기기의 opi-workspace는 worktree가 모두 지워져 있어 그 쪽 기록은 따로 남는다.
- 회차를 시작할 때 이관이 worktree에 만든 프로젝트를 저장소 프로젝트로 접는다. 세션과 그 노드의 `project_id`를 옮기고, 빈 프로젝트는 숨긴다(지우지 않음). 검색 범위는 `nodes.project_id`로 정해져서 벡터는 그대로 둔다. 이 앱에서 시작한 대화나 세션 밖 노드가 있는 프로젝트는 사용자 것이라 접지 않는다.
- 폴더 때문에 건너뛴 기록(`no_project`, 등록 거절)은 파일이 바뀌지 않아도, 저장해 둔 `cwd`를 지금 넣을 수 있게 되면 다시 읽는다. 전에는 크기·시각이 같으면 영영 건너뛰어서, 9/16 이전 코드가 남긴 `no_project` 기록 13개(이 저장소의 88MB 대화 포함)가 남아 있었다.

### 세션별 worktree 기록 (2026-10-17)

- 프로젝트는 저장소 하나에 하나로 두고, worktree 구분은 세션에 둔다. worktree마다 프로젝트를 만들면 같은 저장소의 기억이 갈라지고 사이드바에 폴더가 중첩된다.
  - `sessions.worktree_path`: 대화가 돈 worktree 폴더. 원래 checkout에서 나눈 대화는 비운다. 남아 있는 worktree는 git의 `--show-toplevel`, 지워진 worktree는 상위 폴더 아래 첫 폴더, Codex git 기록으로 찾은 것은 기록된 `cwd`다. 접은 worktree 프로젝트의 세션은 그 프로젝트 폴더다.
  - `sessions.branch`: Claude Code `gitBranch`, Codex `session_meta.git.branch`. 분리된 HEAD(`HEAD`)는 브랜치가 아니다.
  - 이미 있는 세션은 채워진 값을 덮지 않는다(`coalesce`).
- 저장소가 worktree를 만드는 상위 폴더를 `worktree_parents`에 남긴다. 회차마다 git이 보여 준 상위 폴더를 더하고 지우지 않는다. 그래서 그 저장소의 worktree가 모두 지워진 뒤에도 지워진 worktree의 대화가 저장소를 찾는다. 이 기록이 생기기 전에 worktree가 모두 지워진 저장소(이 기기의 opi-workspace)는 여전히 찾지 못한다.
- 사이드바는 세션에 브랜치(없으면 worktree 폴더 이름) 배지를 달고, 작업 위치가 하나라도 있으면 "모든 작업 위치 / 저장소 본체 / 브랜치별" 필터를 보인다. worktree를 만들고 지우는 관리 화면은 두지 않는다. Orca 같은 도구의 일이고 이 앱의 역할은 기억과 대화다.
- 이 앱에서 직접 연 대화(실행 폴더·브라우저에서 추가한 폴더가 worktree인 경우)를 저장소 프로젝트에 넣는 일은 아직 하지 않았다. 실행 중인 세션의 파일·셸 도구가 worktree와 원래 checkout 중 어디서 일할지 먼저 정해야 한다.

### worktree 프로젝트를 접을 때 노드 옮기기 (2026-10-20)

- 증상: 노드가 있는 worktree 프로젝트를 접으면 `UPDATE nodes SET project_id`가 `nodes_immutable` trigger에 막혀 가져오기 회차 전체가 매번 실패했다(`ImportStoreFailed` ← `nodes are immutable evidence`). 10/17의 접기 테스트가 노드 없는 프로젝트만 다뤄서 놓쳤다.
- 결정: secret sweep처럼 이동 전용 permit을 둔다. `node_project_moves(from_project, to_project)`에 행을 쓰고, `project_id`를 바꾸고, 행을 지우는 일을 한 트랜잭션에서 한다. trigger는 그 프로젝트 쌍의 permit이 있고 `project_id` 말고는 아무것도 바뀌지 않을 때만 허용한다. sweep permit은 여전히 텍스트만 바꾼다. 둘 다 아니면 전처럼 거부한다.
- 버린 안: 노드는 두고 접힌 프로젝트를 소유 프로젝트의 alias로 조회 때 해석하는 방식. 검색·회상·임베딩 후보(`nodes_embeddable`)·지식 등 `nodes.project_id`로 범위를 정하는 모든 조회가 alias를 알아야 해서, 하나라도 빠지면 접은 대화가 검색에서 사라진다. permit은 한 곳만 바꾸고 10/17 결정("검색 범위는 `nodes.project_id`로 정해져서 벡터는 그대로 둔다")과 그대로 맞는다.
- `ImportStoreFailed`에 실패 단계 reason(`WorktreeParents`·`Fold`·`Mapping`·`Cursor`·`Title`·`FailureRecord`)을 단다. worker 로그는 `failure`에 `ImportStoreFailed:Fold`처럼 태그와 reason만 따로 남긴다. SQL과 경로는 reason에 넣지 않는다.

### DeltaDB·tryboxi 도입하지 않음 (2026-10-30)

- DeltaDB(delta.dev)와 tryboxi(tryboxi.xyz)를 조사했고, 둘 다 도입하지 않는다.
  - DeltaDB: 편집과 대화를 CRDT delta로 기록하고 클라우드 sync 서버로 공유하는 Zed의 beta 제품이다. 저장소가 클라우드이고 공유가 핵심이라 로컬 `agent.db`에 기억을 쌓는 이 앱의 방향과 맞지 않는다. CLI 플러그인 계약도 beta라 바뀔 수 있다.
  - tryboxi: 에이전트용 로컬 microVM 샌드박스(MIT)다. 셸 스킬 샌드박스(#22)의 읽기·`.env`·캐시 노출 한계를 줄일 수 있지만, macOS Apple Silicon에서만 동작하고 Go·Docker로 직접 빌드해야 하며 1인 프로젝트다. 셸 스킬은 계속 srt로 실행한다.

### web_fetch 내장 도구 (2026-12-02)

- provider에 웹 도구가 없는 모델(OpenAI 호환·로컬)을 위해 `web_fetch` 내장 도구를 둔다. 도구는 Effect 툴 콜(`runTool`)로 넣고, `packages/memory-agent` 안에 둔다(kagi 선례). HTML 정제와 클라이언트는 `src/web-fetch/`, 도구는 `src/tools/web-fetch.ts`다. 별도 패키지는 소비처가 둘 이상이 될 때 추출한다.
- HTML 정제 엔진은 webforai다. 17페이지 실측에서 코드 펜스를 전 페이지 보존하고 빈 출력이 없었던 유일한 후보였다(근거: agent 프리셋 코드 펜스 위키 8/8·bun 46/46·python 32/32 유지, 토큰은 Turndown 전체 변환의 51%; mdream은 main 구조가 없는 HN 937KB·paulgraham 80KB에서 54B·37B로 에러 없이 빈 출력, readdown은 HN 댓글 642개가 모두 탈락, Readability+Turndown은 python 0/32·TS 0/26 코드 펜스 손실). webforai는 순수 TS에 런타임 의존성이 없어 SEA 번들에 실린다.
- 변환 기본값: extract는 `agent` 프리셋, format은 Markdown으로 고정한다. agent 출력이 24,000자를 넘으면 reader도 돌리고, agent가 reader의 2배보다 크면 reader를 택한다. 내비게이션이 많은 문서 사이트(MDN)에서 agent가 Links 섹션으로 불어나는 것의 완화다(32k→12k).
- 결과는 40,000자에서 잘리고 `truncated`로 알린다(kagi_extract와 같다). 비-2xx 응답, 5MB 초과, 루프백·사설 주소 호스트(리터럴 검사만, DNS 조회 없음), 변환 실패, 읽을 내용이 없는 페이지는 `web_fetch_<reason>` 실패로 돌려준다. DNS 수준의 SSRF 검사와 응답 캐시는 두지 않았다.
- effects 계약은 `read`다. 원격 GET이고 요금이 없어 kagi(effectful)와 다르다.
- 웹 검색(DuckDuckGo 등) 내장은 별도 과제로 보류한다. 이 결정에는 넣지 않는다.

## UI·클라이언트

### UI (2026-09-14)

- 대화 기록은 커서 페이지네이션(50개씩, 2026-10-07부터 20개씩)을 유지하고, 위쪽 Intersection Observer로 이전 페이지를 읽는다(2026-09-25). 스트리밍 Markdown과 도구 카드의 높이가 계속 변하므로 메시지 가상화는 제거하고 일반 문서 흐름으로 배치한다. 이전 페이지를 붙일 때 읽던 위치를 보존하고, 맨 아래를 보고 있을 때만 새 출력에 따라 스크롤한다.
  - 2026-10-24에 측정으로 다시 판단했다. 기록이 느린 주원인은 상태가 바뀔 때마다 모든 메시지가 다시 렌더되는 것이었다(2026-10-21 측정). `MessageView`·도구 카드·작업 카드를 memo로 감싸서 스트리밍 틱 1회의 기존 메시지 렌더를 520회에서 0회로 없앴다. `MessageView`는 메시지 참조와, 세션 전체의 승인·작업 목록 중 자기 tool call이 읽는 값만 비교한다.
  - 화면 밖 메시지의 layout을 건너뛰는 `content-visibility: auto`는 쓰지 않는다. 창 너비가 바뀔 때만 이득이었다(행 200개에서 layout 16~23ms → 5~9ms). 흔한 경로인 위로 스크롤에서는 layout이 늘었다(4,000px에 5.5~6.3ms → 8.7~13ms). paint containment는 행 밖으로 나가는 streamdown 표 메뉴를 자르거나 다음 행 밑에 숨긴다.
  - 가상화도 다시 넣지 않는다. memo 뒤에는 행이 늘어도 커밋마다 행당 약 0.017ms만 더 든다. 행 수백 개를 늘 올려 두는 사용이 생기면 다시 본다. 측정 방법과 수치는 `docs/performance-ui-history.md`에 있다.
- 답변은 streamdown으로 스트리밍 마크다운 렌더링한다. 플러그인은 코드 하이라이트(`@streamdown/code`)와 한글 강조(`@streamdown/cjk`)만 쓴다. shadcn의 AI Elements `message`는 Vercel AI SDK 타입과 mermaid, 수식 의존이 따라와서 쓰지 않는다.
- ~~답변 속 이미지는 streamdown 기본대로 표시한다.~~ (2026-10-14 대체) 다른 출처의 http(s) 이미지는 `{호스트}의 이미지 불러오기` 버튼으로 보이고 눌렀을 때만 불러온다. 렌더링 순간 요청이 나가면 모델이 URL에 넣은 내용(도구 결과 포함)이 사용자 동작 없이 외부로 나가기 때문이다. 같은 출처와 data/blob 이미지는 그대로 표시한다. 링크는 이동 전에 확인한다.
  - 같은 검토에서 셸 격리는 #22(샌드박스, 2026-10-14 "셸 스킬 샌드박스"에서 구현)로 미루고, 승인 없는 프로젝트 안 파일 쓰기는 유지한다. 쓰기는 프로젝트 경로 안으로 한정되고 sha256 확인으로 덮어쓰기 충돌을 막는다.
- 입력 영역은 카드 하나(shadcn `input-group`)로 묶는다(2026-09-14 변경). 위에서부터 대기 메시지 목록, 첨부 이미지, 입력창, 툴바(첨부, 상태, 단축키, 중지, 전송) 순서다. 대기 메시지는 상태 아이콘과 짧은 라벨로 표시하고, 편집, 지우기 버튼은 행에 마우스를 올리거나 포커스할 때만 보인다. 단축키 안내(`kbd`)는 Enter의 뜻이 바뀌는 답변 중, 편집 중에만 넓은 화면에서 보여준다. 읽기 전용 탭에서는 입력 카드 대신 안내 카드(`item`)를 둔다.

### 디자인 시스템 린트 (2026-09-16)

- `@shadcn/lint`를 Oxlint JS 플러그인(`shadcn`)으로 루트 `vite.config.ts`의 `lint.jsPlugins`에 등록한다. 패키지는 린트 설정을 가진 루트의 `devDependencies`에 둔다.
  - `vp lint`와 `vp check`는 어느 폴더에서 실행해도 루트 `vite.config.ts`를 `-c`로 넘긴다. Oxlint는 `-c`를 받으면 하위 설정을 찾지 않는다. 그래서 `apps/agent/vite.config.ts`의 `lint` 블록은 적용되지 않는다. 하위 설정으로 읽혔다면 그 안의 `options.typeAware`가 에러를 냈을 것이다. 앱에만 걸 규칙은 루트 `lint.overrides`에서 `apps/agent/**`로 범위를 정해야 한다.
  - 컴포넌트와 테마는 `apps/agent/components.json`(`~/components/ui`, `app/app.css`)과 앱 `tsconfig.json`의 `paths`에서 찾는다. 루트에서 실행해도 찾으므로 `settings.shadcn`은 두지 않는다.
  - 루트에 `typescript`(catalog, 7.0.2)를 둔다. `@shadcn/lint`가 쓰는 `@typescript-eslint/parser`는 peer로 `typescript <6.1.0`을 요구한다. 루트에 TypeScript가 없으면 pnpm이 TypeScript 6을 설치하고, 루트 `vite-plus`도 그 버전으로 묶인다. 이 파서는 `oxc-parser`가 없을 때만 쓰이므로, TypeScript 7과 peer 범위가 맞지 않아도 동작에는 영향이 없다.
  - README가 Oxlint 1.80 이상을 요구해서 Vite+를 0.3.2(Oxlint 1.82.0)로 올린다. 0.3.0의 Oxlint 1.79.0에서도 로드와 진단은 됐다. 0.3.2는 `pack.dts`의 `tsgo: true`를 `generator: "tsgo"`로 바꿨다(utils `vite.config.ts`).
- 여섯 규칙(`no-restyle`, `no-raw-colors`, `no-arbitrary-values`, `no-inline-styles`, `no-unknown-classes`, `require-static-classes`)을 모두 `error`로 켠다. `no-restyle`과 `no-arbitrary-values`는 레이아웃 클래스(`mt-4`, `w-full` 등)를 허용한다(`allow: ["layout"]`).
  - 컴포넌트 폴더 `apps/agent/app/components/ui/**`에서는 `no-restyle`, `no-arbitrary-values`, `require-static-classes`를 끈다. 컴포넌트는 자기 모양을 스스로 정하고 `ring-[3px]` 같은 구조용 값이 필요하다. `no-raw-colors`와 `no-inline-styles`는 그 폴더에서도 켠다.
  - 켠 시점에 `apps/agent/app/entry`에 기존 위반이 84개 있었다(`no-restyle` 75, `no-arbitrary-values` 6, `no-raw-colors` 3).
- 기존 위반은 규칙을 풀지 않고 디자인 시스템 쪽을 넓혀서 없앴다. 화면이 거의 그대로 남는 방법을 골랐다.
  - 토큰: 경고색 `--warning`(`text-warning`, 라이트는 amber-600, 다크는 amber-400 값)과 `text-xs`보다 작은 글자 `--text-2xs`(11px, 섹션 라벨, 단축키 안내), `--text-3xs`(10px, 이미지 번호)를 `app.css`에 둔다. 두 글자 크기는 줄 높이를 정하지 않아, 이전 임의값처럼 부모의 줄 높이를 따른다.
  - 변형: Card `variant="warning"`(승인 요청), Item `variant="card"`(읽기 전용 막대), ItemDescription `variant="destructive"`와 `lines={3}`, Button `variant="ghost-muted"`를 더한다. CardFooter는 기본으로 `gap-2`를 준다.
  - 입력창은 `components/ui/prompt-input.tsx`(`PromptInput`, `PromptInputHeader`, `PromptInputTextarea`, `PromptInputFooter`, `PromptInputButton`)로 옮긴다. InputGroup을 조합해 입력창만의 모양을 디자인 시스템 안에서 정한다.
  - 경로와 주소처럼 코드인 글자는 `font-mono` 대신 `<code>`로 감싼다. 문제 목록은 `FieldError`로 보인다.
  - 컴포넌트 안쪽 배치(아이콘 간격, 설명 두 줄 사이)는 margin으로, 컴포넌트 바깥 틀(슬래시 명령 목록의 테두리와 그림자, 대화 목록 보관 버튼을 hover 때만 보이기)은 감싸는 일반 요소로 준다. 설정 탭 본문의 윗여백은 `pt-3` 대신 `mt-3`이다.
  - `Collapsible`, `CollapsibleTrigger`, `CollapsibleContent`는 스타일이 없는 Base UI 래퍼다. 루트 설정의 `no-restyle` contract로 모든 분류를 허용한다.
  - (2026-10-17) `@shadcn/lint` 0.2부터 Base UI `render` prop도 검사한다. contract에는 shadcn CLI가 스타일 없이 내보내는 래퍼만 넣는다. 넣기 전에 `shadcn add <name> --diff`로 `components/ui` 파일이 CLI 원본과 같은지 확인한다. 지금은 `Collapsible`, `CollapsibleTrigger`, `CollapsibleContent`, `TooltipTrigger`, `DropdownMenuTrigger`, `HoverCardTrigger`가 해당한다.
  - (2026-10-17) `CollapsibleTrigger`에 넣어 둔 커서와 포커스 링 클래스는 CLI 원본에 없었다. 그래서 래퍼를 CLI 원본으로 되돌리고, 같은 클래스를 각 호출부에 둔다. `render`로 `Button`을 쓰는 곳은 Button이 이 스타일을 이미 갖고 있다. 2026-10-01 접힘 UI 결정의 포커스 스타일은 그대로 유지된다.
  - 컴포넌트가 이미 정한 값으로 바뀐 곳이 있다. ItemGroup 간격 8→10px, ItemTitle 안 배지 간격 6→8px, 이미지 hover 미리보기 안쪽 여백 6→10px, 승인 카드 테두리색 amber-500→`warning`.
  - 입력창의 `rounded-xl`과 `text-sm`은 이 정리 전부터 적용되지 않는다. InputGroup의 `has-[textarea]:rounded-md`와 Textarea의 `md:text-xs/relaxed`가 이긴다. 이번 정리는 이 동작을 바꾸지 않았다.

### 화면 테마와 세션 제목 (2026-09-17)

- 테마는 시스템 설정을 기본으로 하며 라이트·다크를 선택해 브라우저에 저장한다. 첫 화면에도 적용하고 시스템 테마 변경을 따라간다.
- 로컬 세션은 처음 저장된 사용자 메시지(비밀 제거 후)를 공백 정리해 최대 60자로 제목에 쓴다. 긴 제목은 말줄임표를 붙이며 빈 텍스트는 `이미지 대화`로 표시한다. 기존 제목과 가져온 세션은 덮어쓰지 않는다.
- 제목 자동 저장 도입 전 로컬 대화도 조회 시 저장된 첫 사용자 메시지로 제목을 표시한다. 명시된 제목·가져온 대화는 그대로 유지한다. (2026-09-17 보완)
- 선택한 세션에 제목이 없으면 목록을 1초 간격으로 갱신하여 첫 메시지 제목을 표시한다.

이 저장소의 제품과 설계 결정을 날짜와 함께 기록합니다. 결정이 바뀌면 해당 내용을 현재 결정으로 교체하고 날짜를 갱신합니다. 이전 결정은 git 기록에서 확인할 수 있습니다.
요구사항의 원본은 이전 프로젝트(`topic-generactive-ai-agent`)의 PRD R01-R19이며, 여기서는 그중 이 저장소에서 바꾸거나 구체화한 부분만 적습니다.

### 화면 문구와 줄바꿈 (2026-09-17)

- 화면 문구는 해요체 문장으로 쓴다. 가운뎃점(·)으로 나열하지 않고 "와/과"나 쉼표로 잇는다. 배지처럼 짧은 이름 외에는 명사 조각 대신 문장으로 쓴다.
- 이름이나 값 뒤에 조사가 붙어야 하면 "을(를)"로 함께 적지 않고, 조사가 필요 없는 문장으로 바꾼다(예: "MCP 도구 X 실행을 승인할까요?", "쓸 수 있는 모델 목록에 없어요: X").
- 본문은 `word-break: keep-all`과 `overflow-wrap: anywhere`로 줄바꿈한다. 한국어는 낱말 단위로 끊고, 공백 없는 경로나 URL은 칸을 넘지 않게 아무 데서나 끊는다. 명령과 경로만 담은 `code`는 `break-all`을 그대로 쓴다.
- `color-scheme`은 OS 설정이 아니라 `.dark` 클래스를 따른다.

### 설정 창 구성 (2026-09-17)

- 설정 창은 크기를 고정하고(너비 약 768px, 높이 최대 640px), 페이지를 바꿀 때 내용만 스크롤한다. 왼쪽 메뉴는 연결(웹 검색, MCP 서버, 외부 에이전트), 기억(대화 가져오기, 임베딩), 지침(Skills)으로 묶는다.
- 모든 페이지는 같은 머리를 쓴다: 제목, 상태 배지, 1-2줄 설명, 주요 버튼. MCP 서버, 외부 에이전트, Skills처럼 선택한 프로젝트의 파일을 읽는 페이지는 프로젝트 이름을 배지로 보인다.
- 설정 파일 경로는 한 줄로 줄여 보인다(홈은 `~`, 프로젝트 안은 프로젝트 이름부터). 전체 경로는 복사 버튼으로 준다.
- 신뢰 버튼 문구는 신뢰하기, 다시 신뢰하기(설정이 바뀜), 사용 중지로 통일한다.

### 로컬 API와 이벤트 연결 (2026-09-24)

- 전역·프로젝트·세션 쿼리 변경 알림은 `/api/events` SSE 하나로 전달한다. 클라이언트는 이벤트 범위와 주제에 맞는 TanStack Query 키를 즉시 무효화한다. 첫 연결에서는 조회와 구독 사이의 변경을 보정하고, 재연결에서는 서버 revision이 달라졌을 때만 앱 쿼리를 다시 조회한다. (2026-09-24 보완)
- Work Trace SSE는 저장된 cursor를 기준으로 변경을 알려준다. trace 쿼리는 타이머로 무효화를 늦추지 않고, 조회 중에 들어온 변경을 완료 후 한 번 더 조회해 최신 상태를 받는다. (2026-09-24 보완)
- 계정 추가 로그인이 다른 탭에서 끝나면 서버가 `auth` 이벤트를 보내고, 페이지는 로그인 상태와 계정 목록을 다시 조회한다. 기다리는 동안 1초 폴링하지 않는다. 남은 주기 조회는 로그인 만료를 확인하는 60초 조회와 설정 화면을 열어 둔 동안의 RRSI 실험 상태 5초 조회뿐이다. (2026-10-14)
- 보이지 않는 탭은 앱 이벤트와 Work Trace SSE를 닫고, 다시 보일 때 연결하며 저장된 상태를 재조회한다. 여러 탭에서 오래 열린 SSE가 일반 API 요청의 연결 슬롯을 차지하지 않도록 한다.
- 실행 중지와 OAuth 상태 조회·모델 목록 호출에는 제한 시간을 둔다. 백엔드 작업이 늦어도 요청을 무기한 기다리지 않게 한다.
- 세션 상태에서 필요한 마지막 실행 기록은 실행 이력 전체 대신 최신 1건만 조회한다.

### 클라이언트 데이터 표현 (2026-09-24)

- 화면은 서버 응답 배열을 별도 `Map`/`Set` 인덱스로 복제하지 않고, 필요한 항목을 배열에서 직접 찾는다. Work Trace의 task와 대기 승인, 첨부 이미지가 이에 해당한다. 일시적인 메시지 배치 위치는 ID별 객체로 보관한다.
- 고정된 표시 문구와 오류 분기는 객체 또는 `switch`로 표현한다. 브라우저 내부 구독자 등록은 서버 응답과 관계가 없으므로 알림 구독 집합을 유지한다.

### 화면 데이터와 이미지 생성 흐름 (2026-09-24)

- 서버 조회는 `entry/queries`의 계층형 키와 `queryOptions`로 정의하고 도메인 훅에서 읽는다. 프로젝트와 세션에 딸린 조회는 부모 키 아래에 둬 설정 변경, 작업 추적 갱신, 세션 변경 시 필요한 범위를 무효화할 수 있게 한다. 변경 요청이 성공하면 관련 키를 무효화해 서버 스냅샷을 다시 읽는다. 낙관적 변경을 하지 않는 한 `setQueryData`로 조회 결과를 직접 덮어쓰지 않는다.
- 프로젝트 선택, 세션 소유권처럼 조회가 조건부인 화면은 `useQuery`를 쓴다. 항상 조회할 수 있는 설정 페이지는 `useSuspenseQuery`를 쓰고 페이지마다 로딩과 오류 재시도 경계를 둔다.
- 이미지 생성 요청은 mutation이 진행 상태와 결과를 소유한다. 공급자 간 실행 승인이 필요하면 한 창에서 이번 요청 승인, 항상 승인, 취소를 선택한다. 승인 취소나 요청 실패 때 작성 중인 프롬프트를 보존한다.
- 화면 파일은 `chat`, `session`, `settings`, `navigation`, `media`, `queries`, `events`, `shared`로 묶는다. URL 진입점과 HTTP 클라이언트는 `entry` 루트에 둔다.
- 설정 창은 `overlay-kit`으로 연다. 창의 `open` 상태는 overlay가 소유하고, 사이드바 버튼과 대화 명령은 같은 열기 함수를 사용한다. 설정 변경으로 낡아진 조회는 각 mutation의 `onSuccess`에서 무효화한다.
- 메인 화면의 로그인·모델·프로젝트·세션 조건은 `ts-pattern`의 완전 매칭으로 렌더링한다. JSX를 임시 변수에 대입하는 분기를 두지 않는다.

### 접힘 UI 구성 (2026-10-01)

- 한 섹션을 여닫는 UI는 Base UI 기반 `components/ui/collapsible.tsx`의 `Collapsible`, `CollapsibleTrigger`, `CollapsibleContent`로 구성한다. 계정 설정, 진단 정보, 증거 원문처럼 직접 만든 `<details>/<summary>`도 같은 접근성 동작과 키보드 포커스 스타일을 사용한다.
- 사이드바 그룹은 [shadcn Base UI Sidebar](https://ui.shadcn.com/docs/components/base/sidebar)의 `SidebarGroup` + `Collapsible` 조합을 기준으로 삼는다. 여러 항목이 하나의 집합으로 열리고 닫혀야 할 때만 Accordion을 사용한다.
- 채팅 사이드바의 계정/모델과 프로젝트 접힘 버튼은 동일한 높이·여백과 오른쪽 ChevronDown 아이콘을 사용한다. 열리면 아이콘을 180도 회전한다.
- 펼친 내용에서는 계정과 모델을 각각 이름 붙인 구역으로 보여주고, 프로젝트 선택과 현재 프로젝트의 설정을 분리한다. 추론 강도와 권한 모드는 선택 목적이 보이도록 라벨을 붙이며, 중복 설명은 반복하지 않는다.

### 브라우저 provider schema와 빌드 출력 경계 (2026-10-04)

- 브라우저에서 사용하는 provider schema는 `memory-agent/provider-contracts` 전용 진입점에서 가져온다. 서버 서비스·worker·Node 모듈을 re-export하는 패키지 루트를 값 import로 사용하지 않는다.
- 앱의 TypeScript 검사는 원본 코드와 React Router 생성 타입을 대상으로 한다. 패키징 산출물인 `build`·`dist`의 복사된 runtime TypeScript는 제외한다. `pnpm build` 이후에도 동일한 원본 타입 검사가 가능해야 한다.

#### 빌드 경고 재검증

- `pnpm build`는 수정 전후 모두 성공했다. 브라우저의 Node 모듈 externalization 경고는 564개에서 0개로 줄었고, 서버 worker URL에 대한 asset 경고도 없어졌다. 메인 route 청크는 3,011.83 kB에서 1,037.79 kB로 줄었다 (gzip 883.20 → 324.42 kB). 이 수치는 이번 checkout의 빌드 스냅샷이다.
- 500 kB 초과 청크 경고는 남아 있다. 메인 route와 일부 syntax grammar·WASM 청크가 대상이며, 경고 제한을 올리거나 숨기지 않는다. 초기 로드·문법 로딩 정책의 별도 최적화 대상이다.
- Node 실행 파일 번들에서는 React Router의 `use client` 지시문 보존 경고가 남고, Vite+ pack의 `exe` 실험적 옵션 안내도 출력된다. 이번 변경에서 RSC 동작이나 패키징 방식을 변경하지 않는다.

### Node SSR에서 브라우저 storage 조회 방지 (2026-10-04)

- `react-simplikit@0.3.1`의 root import는 storage 모듈을 초기화하며 `localStorage`·`sessionStorage`를 조회한다. Node 26 개발 서버의 첫 SSR 요청에서 `--localstorage-file` 없는 localStorage getter가 경고를 내는 것을 trace로 확인했다. 앱의 테마 hook effect가 원인은 아니다.
- pnpm dependency patch로 ESM·CommonJS의 storage probe에 browser `window` 존재 검사를 추가한다. SSR에서는 기존 메모리 fallback을 사용하고, 브라우저에서는 기존 storage probe를 유지한다. Node storage 파일을 추가하거나 경고를 전역 억제하지 않는다.
- Node의 storage getter를 접근 시 실패하도록 정의한 회귀 테스트에서 두 module 형식의 root import가 storage를 읽지 않는지 확인한다. 별도 개발 서버의 실제 SSR 200 응답에서도 trace 경고가 사라지는지 확인한다.

### 응답량과 독립적인 tool 상세 렌더 지연 (2026-10-07)

- 접힌 tool card에서는 detail subtree와 JSON pretty 계산을 만들지 않고 실제 펼침에서만 생성한다. 원본 인자·결과·API/pageSize는 바꾸지 않으며 상태/승인 badge와 SVG preview는 유지한다.
- 같은 20 tools·동일 대형 인자/결과를 실제 브라우저에 전달한 전후 비교를 사용한다. historical eager 동작은 browser module의 guard 한곳만 재현하며 working source/DB를 되돌리지 않는다. 양측 동일 React Profiler를 사용하고 production build/p95로 보고하지 않는다.
- SSR shell/bootstrap, history 응답 이후 client/SDK/React 처리, DOM/layout counter를 구분한다. Profiler commit timestamp를 DOM commit duration으로, renderer TaskDuration을 최장 blocking으로 계산하지 않는다. 측정 및 회귀 범위는 `docs/performance-ui-history.md`에 기록한다.

### 모델 목록 대기와 로컬 기록 표시 분리 (2026-10-07)

- 기존 프로젝트/세션 URL의 `SessionView`는 공급자 인증·모델 카탈로그 선택 placeholder보다 먼저 mount한다. 로컬 기록 조회와 shell은 카탈로그 완료나 오류 때문에 숨기지 않는다. API의 실제 세션/인가 검증은 유지한다.
- 모델/인증 준비 여부는 `sendingEnabled`로 변경 동작에 적용한다. 자동 queued turn도 이 gate를 건너뛰지 않으며, 준비 상태가 돌아오면 이전 snapshot을 재사용하지 않고 현재 서버 run/queue를 재조회한 뒤 기존 완료-run 조건을 확인한다.
- 브라우저 검증은 remote catalog를 보류한 채 shell/기록과 A→B→A 표시를 확인하고 503·늦은 B 기록 반환 후 A 격리를 확인한다. lease 응답은 브라우저 fixture이며 실제 서버 변경/모델 실행은 하지 않는다. 이는 독립 hydration/render 비용 측정과는 별개의 검증이다.

### 프로필·프로젝트 사이드바 접힘과 계정 관리 (2026-10-12)

- 사이드바 접힌 프로필은 `공급자 / 모델`만, 연결 이상 시에만 상태를 덧붙인다. 펼치면 구독 공급자의 `계정 목록`에서 계정 추가·전환·이름 변경·해제와 계정별 한도 상태를 본다. 목록·한도 조회는 펼쳤을 때만 실행한다. 한도 조회 요청 자체의 실패는 `조회 불가`와 구분해 표시한다.
- 접힌 프로젝트 표시는 선택된 프로젝트 이름만 보이고, 접근성 이름은 `프로젝트 <이름>`으로 맥락을 유지한다. 선택이 없으면 `프로젝트 선택`을 보인다.

### 프로젝트 보관 해제·폴더 열기·콤보박스 선택 (2026-10-25)

- 프로젝트 선택은 Select 대신 검색되는 콤보박스(shadcn `combobox`)다. 보관한 프로젝트는 같은 목록의 `보관된 프로젝트` 묶음에 나오고, 고르면 보관 해제(`hidden: false`)한 뒤 그 프로젝트로 옮긴다. 보관된 목록은 `GET /api/projects?hidden=1`이다. 같은 폴더를 다시 추가해 되살리는 기존 경로도 그대로 둔다.
- 프로젝트 추가 버튼은 `폴더 열기`다. 서버(`POST /api/projects/pick`)가 실행 중인 기기의 폴더 대화상자(macOS `osascript choose folder`, Windows `FolderBrowserDialog`, Linux `zenity`·`kdialog`)를 띄우고 고른 경로만 돌려준다. 등록은 기존 `POST /api/projects`와 경로 검사를 그대로 거친다. 로컬 앱이라 서버 기기가 사용자 기기다.
- 이미 목록에 있는 폴더를 고르면 그 프로젝트를 선택한다. 대화상자가 없는 호스트이거나 고른 폴더가 거부되면 경로 입력 대화상자를 연다(거부 사유와 고른 경로를 채워서). 취소하면 아무것도 하지 않는다.

### 실행 중인 백그라운드 작업을 상태줄 팝오버로 표시 (2026-10-30)

- 현재 세션에서 아직 돌고 있는 백그라운드 작업(`background_shell`, `background_external_agent`)은 입력창 아래 상태줄 왼쪽, 컨텍스트 표시(`ContextMeter`)의 반대편에 `백그라운드 N개`(`BackgroundTaskIndicator`)로 보인다. 누르면 shadcn Popover로 목록이 열린다. Work Trace 패널을 열지 않아도, 입력창 위 공간을 차지하지 않고 무엇이 돌고 있는지 알 수 있게 하기 위해서다. 처음에는 입력창 위에 목록을 늘어놓았으나 자리를 많이 차지해 상태줄로 옮겼다.
- 상태가 queued·running·waiting·resuming이고 보관·삭제 요청이 없는 작업만 센다. 남은 작업이 없으면 표시를 그리지 않고, 컨텍스트 값이 아직 없는 대화라도 돌고 있는 작업이 있으면 상태줄을 그린다. 팝오버 항목은 종류(셸 명령/외부 에이전트), 제목(없으면 요청), 지난 시간, 마지막 heartbeat 단계를 보이고, 누르면 `work-trace:open`으로 Work Trace 상세를 연다.
- 새 API나 구독 없이 `chat-panel`이 이미 쓰는 `useWorkTrace(sessionId)`의 작업 목록을 거른다. 갱신은 그 SSE를 따른다.
- 우선 목록만 둔다. 중지·재시도 버튼은 목록을 써 본 뒤 정한다(사람이 쓰는 취소 API는 아직 없고 모델 도구 `cancel_background_task`만 있다).
- Work Trace 패널은 그대로 둔다. 메시지 안 작업 카드와 이 팝오버가 상세 화면으로 쓰고 있어서, 정리 여부는 사용해 본 뒤 따로 정한다.

### 버튼·목록 카드 variant 규칙 (2026-11-02)

- 주 액션은 화면이나 행마다 하나만 `default`(채운 버튼)다. 나머지 보조 액션은 `outline`이다. `Button`의 기본 variant가 `default`이므로, 보조 버튼은 variant를 꼭 적는다.
- 폼 제출 버튼은 설정 화면과 다이얼로그 모두 `default`다. 전에는 설정 화면만 `outline`이어서 같은 "저장"이 화면마다 다르게 보였다.
- 다이얼로그·인라인 폼의 취소는 `outline`이다. `ghost`와 `ghost-muted`는 글자 색만 달라서 같은 자리에 섞이면 의도 없이 명암만 달라진다.
- 행 안의 아이콘·보조 액션(이름 저장, 복원, 삭제 등)은 `ghost-muted`다. 삭제도 행에서는 `ghost-muted`이고, 확인 다이얼로그의 실행 버튼만 `destructive`다.
- 켜짐/꺼짐을 variant로 보일 때는 켜짐 `secondary`, 꺼짐 `ghost`다.
- 앱 전체에서 사용자에게 전하는 뜻이 같으면 화면이 달라도 같은 색의 버튼을 쓴다. 뜻별 색은 다음과 같다.
  - 저장·제출, 멈춘 작업 계속(`계속`, `이어서 작업`): `default`
  - 취소·닫기(폼과 다이얼로그), 다시 시도·다시 연결, 기본값으로 되돌리기: `outline`
  - 목록 행에서 무언가를 켜거나 연결하는 동작(신뢰하기, MCP 로그인, 브라우저에서 로그인, 계정 추가): `outline`. 행마다 채운 버튼이 늘어서지 않게 한다.
  - 승인·허용·결정 답처럼 사용자의 동의를 받는 버튼: 고르기 전에는 `outline`
  - 행 안에서 끄거나 지우거나 되돌리는 동작(사용 중지, 로그아웃, 키 삭제, BTW 삭제, 로그인 취소, 다시 로그인, 대기 메시지 편집·지우기, 순서 위·아래): `ghost-muted`
  - 확인 다이얼로그의 실행 버튼만 `destructive`
  - 예외: 되돌릴 수 없는 동작을 여는 버튼이 그 화면의 주 컨트롤일 때(Goal "중단", 카드 편집의 "카드 취소")는 여는 버튼도 `destructive`로 두고, 누르면 확인 다이얼로그(`AlertDialog`, 실행 버튼 `destructive`)를 거친다. 바로 실행되지 않으므로 빨간색이 실수를 부르지 않는다.
- 칸반 보드 시트의 단축키(⌨) 버튼은 제목 줄 닫기 버튼 옆에 둔다. 보드 전체의 단축키라 대화 필터 줄에 붙어 있을 이유가 없다.
- 사이드바의 작업 위치 필터는 "새 대화" 버튼과 같은 줄에 두지 않는다. 둘 다 드롭다운이 달린 버튼이라 나란히 있으면 어느 쪽이 필터인지 헷갈렸다. 필터는 대화 머리글 아래 한 줄을 차지하는 선택 상자 모양(가지 아이콘 + 현재 위치 이름 + 펼침 화살표)이다. 모든 위치일 때는 `ghost-muted`이고, 걸러 보는 중일 때는 `secondary`다.
- 다른 공급자 이미지 승인(`cross-provider-approval`)의 "항상 허용"은 외부 전송·과금 동의를 영구히 저장하므로 "이번만 허용"과 같은 `outline`이다. 기본 선택처럼 보이지 않게 채운 버튼을 두지 않는다.
- 칸반 보드의 펼친 열은 카드가 없어도 모두 같은 폭을 나눈다. 빈 열을 좁게(8rem) 두던 "칸반 보드 화면을 덜어낸다 (2026-10-31)"의 결정을 바꾼다. 열마다 폭이 달라 보드가 고르지 않아 보였고, 폭을 내주려면 열을 접는다.
- 채팅 메시지에서 이어진 추론·도구 호출은 한 trace 묶음(`Trace`, 6px 간격)으로 묶는다. 본문 글과 서브에이전트 작업 카드는 그 묶음과 12px 떨어진다. 작업 카드의 버튼은 모두 `sm`이고, 행 안 액션 규칙대로 보관·삭제·Work Trace 보기는 `ghost-muted`다(삭제의 빨간색은 확인 다이얼로그에만).
- 목록 카드는 `Item variant="outline"` 하나로 쓴다. 손으로 쓰는 점선 테두리는 빈 상태·드롭 영역 안내에만 쓰고, 인라인 폼·상태 상자는 실선 `border`다.
- 요약 숫자(칸반 보드 머리의 실행 중인 대화·칸반 실행·완료 등)는 배지로 감싸지 않는다. 이름은 흐린 색, 숫자만 본문 색 `font-medium tabular-nums`로 두고 항목 사이를 16px 띄운다. 배지는 사용자의 손이 필요한 숫자("판단 대기")에만 쓴다. 숫자마다 배지를 달면 테두리가 다시 늘고 정작 손이 필요한 항목이 묻힌다.
- 펼침 버튼처럼 바로 아래 내용에 딸린 컨트롤은 그 내용이 시작하는 쪽(왼쪽)에 붙인다. 양끝 정렬(`justify-between`, `ml-auto`)은 시트 제목과 닫기처럼 시트 전체에 걸리는 요소에만 쓴다. 넓은 시트에서 딸린 컨트롤을 오른쪽 끝으로 밀면 사이에 빈 띠가 생겨 연결이 끊겨 보였다.

## 배포·개발 환경·성능

### 배포: 실행 파일 (2026-09-15)

- 앱은 실행 파일 하나(`context-agent`)로 배포한다. 실행하면 웹 앱 서버와 에이전트가 한 프로세스에서 뜨고 브라우저를 연다. Node나 저장소가 필요 없다.
- 실행에 필요한 파일은 사용자 공간인 저장 루트 아래에 둔다.
  - 실행 파일 안의 파일(클라이언트 빌드, Kiwi worker, 네이티브 패키지와 임베딩 패키지, codex 매니페스트)은 첫 실행 때 `runtime/<해시>`에 한 번 풀고, 다른 빌드의 폴더는 지운다.
  - codex는 `runtime/codex-*`에 처음 필요할 때 받는다(위 "인증과 모델").
  - 모델은 지금처럼 `models/`에 처음 쓸 때 받는다.
- 서버는 Hono 없이 React Router 핸들러(`@react-router/node` `createRequestListener`)와 `node:http`로 만든다(`apps/agent/server/`).
  - `127.0.0.1`에만 연다. 기본 포트는 5173(ACP 기본 주소와 같음)이고, 사용 중이면 이유를 알리고 끝낸다.
  - 옵션: `[폴더]`(프로젝트로 열 폴더, 없으면 실행 위치), `--port`, `--no-open`, `--storage`.
  - Host 검사: 루프백 이름(`127.0.0.1`, `localhost`, `[::1]`)이 아닌 Host는 403. DNS rebinding으로 다른 사이트가 이 서버에 붙는 것을 막는다(R14). 개발 서버는 Vite의 host 검사에 맡긴다.
  - 기존 교차 사이트 검사(`rejectCrossSite`)는 그대로 둔다.
- 번들: 서버 빌드가 JS 의존성을 모두 담고, `vp pack`이 `server/main.ts`와 함께 한 파일(`dist/context-agent.mjs`)로 묶는다. `vp pack --exe`(Node SEA)가 같은 번들에 런타임 파일을 asset으로 넣어 실행 파일을 만든다(`vp run package`).
- SEA 제약: SEA 본문은 디스크 파일을 `import()`하지 못한다. memory-agent는 네이티브 패키지와 임베딩 패키지를 `require`로만 불러온다(transformers는 Node CommonJS 빌드). worker 안에서는 ESM import가 된다.
- 넣는 패키지와 크기: turbovec, `@napi-rs/keyring`, transformers, onnxruntime(이 플랫폼 bin만), sharp, kiwi-nlp와 그 의존성. 런타임 74 MB, darwin-arm64 실행 파일 238 MB.
  - 뺀 것: `onnxruntime-web`(transformers Node 빌드가 쓰지 않음), onnxruntime-node의 설치 스크립트 의존성.
- 플랫폼마다 그 플랫폼 기기에서 빌드한다. pnpm은 이 기기용 optional 패키지만 받고, turbovec은 이 기기에서만 빌드된다.
- 릴리스는 macOS arm64와 Windows x64만 한다(2026-09-15). GitHub 릴리스를 발행하면 `.github/workflows/release.yml`이 각 러너에서 빌드, 스모크 테스트 뒤 `.tar.gz`/`.zip`(실행 권한 보존)과 `.sha256`을 릴리스에 올린다. Linux는 로컬 빌드만 지원한다: 빌드한 기기의 glibc에 묶이고, 로그인 토큰을 둘 Secret Service가 헤드리스, WSL에 없어서다. 준비물과 절차는 `docs/building.md`.
  - turbovec 애드온(`memory-turbovec.node`)은 저장소에 없어서 새로 받은 기기에서는 Rust(윈도우는 MSVC 빌드 도구도)가 있어야 한다. `vp run package`가 turbovec `build`를 먼저 돌린다(아래 "개발 규칙"). 패키징은 필요한 네이티브 파일(turbovec, onnxruntime, keyring, sharp, Kiwi WASM)이 하나라도 없으면 무엇을 해야 하는지 알리고 멈춘다. 빠진 채로 만든 실행 파일이 첫 검색에서야 실패했기 때문이다.
- 윈도우 차이는 `packages/memory-agent/src/runtime/host.ts` 한 곳에서 다룬다. 플랫폼을 인자로 받아 두 갈래를 모두 테스트한다. 윈도우 기기에서 실제로 실행해 보지는 않았다.
  - 앱이 직접 실행하는 도구(codex, git)는 PATH의 절대 경로 항목에서만 찾는다(윈도우는 PATHEXT 포함). 넘기는 환경 변수는 시스템 폴더와, 윈도우에서 프로그램 실행에 필요한 변수(`SystemRoot`, `ComSpec`, `TEMP` 등)뿐이다. codex에는 자격 증명 저장소를 위해 사용자 폴더 변수(`USERPROFILE`, `APPDATA` 등)도 넘긴다.
  - 셸 도구: POSIX는 `$SHELL -c`(없으면 `/bin/sh`)와 프로세스 그룹 종료, 윈도우는 `cmd.exe /d /s /c`와 `taskkill /T /F`(SIGTERM이 없음).
  - 외부 에이전트는 `cross-spawn`으로 실행해 윈도우의 `npx.cmd` 같은 실행기도 인자를 따옴표 처리해 띄운다. 끝낼 때는 실행기뿐 아니라 프로세스 트리를 끝낸다.
  - 실행 폴더를 프로젝트로 열 때 실행 파일 자신의 폴더도 제외한다(윈도우 탐색기 더블클릭은 거기서 시작).
  - 서버는 SIGHUP(윈도우 콘솔 창 닫기 포함)에도 codex와 인덱스 잠금을 정리한다.
  - 받은 압축(codex, Kiwi 모델)은 윈도우에서 `System32\tar.exe`(bsdtar)로 푼다. PATH 앞에 Git for Windows, MSYS의 GNU tar가 있으면 `C:\…`를 원격 `host:path`로 읽어 실패하기 때문이다. 풀린 폴더를 옮길 때는 백신이 방금 쓴 실행 파일을 검사하느라 잡고 있을 수 있어, `EPERM`, `EACCES`, `EBUSY`면 최대 약 10초 다시 시도한다.
- 실행 파일은 `NODE_OPTIONS`를 무시한다(SEA `execArgvExtension: "none"`). 개발 도구나 사용자의 Node 플래그가 배포된 앱을 바꾸거나 깨뜨리지 않게 하기 위해서다.
- `vp run package`, `vp run smoke-package`는 캐시하지 않는 vite task다. Vite Task의 파일 추적 아래에서는 띄운 실행 파일이 응답하지 않아서, 스모크가 캐시 모드에서 실패했다.
- 서명과 공증은 로컬에서 한다(2026-09-16). CI는 지금처럼 ad-hoc 서명한 실행 파일만 만들고, Developer ID 서명과 공증은 인증서를 가진 사람의 기기에서 `vp run notarize`로 한다. 인증서와 Apple 자격 증명을 GitHub secrets에 두면 그 저장소에 쓰기 권한이 있는 누구나, 어떤 워크플로 변경으로든 우리 이름으로 서명할 수 있게 된다. 릴리스가 잦지 않아서 수동 한 단계로 충분하다.
  - 서명은 항상 `vp pack` 뒤에 한다. `postject`가 SEA 블롭을 넣으며 Mach-O를 고쳐서 Node가 달고 온 서명이 깨진다.
  - 공증 조건이라 하드닝 런타임을 켜고, 인증서가 없을 때(ad-hoc)도 같은 설정으로 서명해 배포본과 같게 동작시킨다. `apps/agent/entitlements.plist`의 예외는 없으면 실행이 안 되는 것들뿐이다: V8 JIT 두 개, codex를 자식 프로세스로 띄우기 위한 dyld 환경 변수, 그리고 라이브러리 검증 해제.
  - 라이브러리 검증을 해제해야 한다. 네이티브 애드온(turbovec, onnxruntime, sharp, keyring)은 첫 실행 때 저장 루트에 풀려서 로드되고, 우리 Team ID로 서명돼 있지 않다. ad-hoc 서명에서는 이 검증이 실제로 걸리지 않으므로 Developer ID로 처음 서명한 빌드는 스모크 테스트를 다시 돌려 확인한다.
  - 배포물은 `.dmg`다. 맨 Mach-O 실행 파일에는 공증 티켓을 붙일 수 없고, 티켓이 없으면 인터넷이 없는 Mac에서 여전히 경고가 뜬다. `.tar.gz`는 CI가 만드는 서명 없는 빌드로 남는다.
  - 미룬 것: `.app` 번들, 자동 업데이트, Windows 코드 서명(EV 인증서).
- 검증은 `vp run smoke-package`로 한다. 실행 파일을 저장소 밖에서 임시 저장 루트로 띄워 첫 실행 자원 풀기, Host, 교차 사이트 차단, codex 받기, 검증, 실행, 프로젝트, 세션, keyring, acp, 종료 정리, 두 번째 실행 재사용을 확인한다.
  - 측정: 첫 실행 3초, codex 받기 11초, 두 번째 실행 0.5초.

### 개발 backend 변경 감지 (2026-09-21)

- HMR frontend와 안정 backend의 build id가 다르면 모든 browser fetch가 `backend_restart_required`와 `backend_restarting` 응답을 감지한다. 일반 JSON API뿐 아니라 채팅 SSE도 같은 전역 상태를 올린다.
- Fast Refresh 대상인 `app/entry/*.tsx`는 런타임에 React 컴포넌트만 export한다. 훅, context, 변환 함수, 초기 실행 스크립트는 `.ts` 모듈로 분리하고 `react/only-export-components`를 오류로 검사한다. 타입 전용 export와 React Router가 요구하는 route export는 예외다.
- 재시작 필요 상태에서는 대화 초안을 보존한 채 입력, 첨부, workflow 변경과 전송을 비활성화한다. 화면 위 경고는 유지하며, backend는 차단한 method, path, backend build id와 browser build id를 터미널에 기록한다.

### 개발 서버의 네이티브 빌드 (2026-09-26)

- `pnpm dev`와 `pnpm dev:agent`는 안정 backend를 빌드하기 전에 `vp run turbovec#build`를 실행한다. 네이티브 빌드 실패 시 backend와 frontend를 시작하지 않는다. 기존의 React Router 직접 빌드 경로는 Vite Task의 의존 빌드를 거치지 않아 새 checkout에서 `memory-turbovec.node` 없이 시작하려 했다.

### 반복 API 지연의 제한된 계측과 no-HMR backend 검증 (2026-10-07)

- SQL 추가 검증은 과도한 전체 조회 여부에 한정한다. 약10초 지연이 기동 이후 반복될 때만 해당 지연을 조사한다.
- API GET 계측은 개발 모드 또는 기존 `--dev-backend`에서만 숫자형 단계시간을 제공한다. 모델·계정·토큰·오류본문은 노출하지 않고 응답 JSON·인가·POST 계약을 유지한다.
- stable dev backend는 빌드된 no-HMR 런타임이므로, 현재 소스 검증과 live API 증거를 build fingerprint로 구분한다. 프론트엔드 cwd가 같다는 사실만으로 backend가 현재 소스를 실행한다고 간주하지 않는다.
- active run·승인 및 병행 리팩토링을 보존하기 위해 현재 서버를 임의 종료하지 않는다. live 단계 계측은 coordinated backend 재빌드·재기동 후 확인하며 적용되지 않은 코드를 성능 개선 완료로 보고하지 않는다.

### 개발 서버 시작 실패의 프로세스 정리 (2026-10-07)

- 개발 backend manifest를 쓰기 전에 상위 build 디렉터리를 생성한다. 서버 준비 확인·manifest 기록·frontend 시작 중 어느 단계에서 실패해도 해당 실행이 만든 backend와 frontend를 종료한다.
- manifest 삭제는 기존 build ID 소유권 확인을 유지하며 다른 실행이 만든 manifest를 지우지 않는다.

### Local API: limited final verification (2026-10-08)

- After the user's rebuild/restart, served/current backend fingerprints match `b69717d9c665d257f255185d`. Twenty subsequent observations per endpoint reproduce no ≥10-second delay; all 84 requests, including first observations and static/health controls, return 200. This is bounded observation, not proof of a permanent cure or causal attribution to the FTS edit across parallel refactoring.
- Residual API/health wall-time maxima are 3.7–3.8 seconds while static remains below 30 ms. Retain this as unresolved; do not claim the local API p95 target was met. The first observed catalog request (291 ms) is not proven cold startup.
- Follow Goal v6/Plan v13: do not expand deep API/SQL investigation when the later ten-second episode is not reproduced. Targeted final current-source regressions pass 59/59 across 11 existing files, with search format/lint/type passing. Reuse earlier storage/bytes/UI/0.0.13 browser and rollback evidence explicitly as historical; parallel frontend changes are not re-benchmarked by these tests.
- No operating DB mutation, model/tool replay, schema change or assistant-initiated service restart in this verification. See `performance-api-streaming.md` for measurements and limits.

### dev 중복 실행과 시작 실패의 명시적 종료 (2026-10-11)

- dev 감독 프로세스는 자신이 시작할 backend/UI 포트의 사용 가능 여부를 backend build 전에 확인한다. 포트 충돌은 종료 코드 1로 보고하고 기존 서버는 유지한다. 의존성 빌드는 기존 Vite+ task 순서를 유지한다.
- backend 준비 대기는 해당 자식 프로세스의 종료와 함께 감시한다. 이미 종료된 자식의 exit를 뒤늦게 기다리며 멈추지 않는다. UI 주소는 실제 Vite loopback 기본값인 `localhost`로 안내한다.
- 동일 기본 명령의 재현·정상 시작·중복 실행, 격리 dev 회귀 17개, 실제 5173 UI 및 5180 health와 DB schema/기존 복구 기록 보존을 확인했다. 자세한 결과는 [dev 시작 검증](dev-startup-failure-2026-10-11.md)에 기록한다.

### native search worker의 시작 의존성 제한 (2026-10-11)

- Native search worker는 필요한 공식 `@effect/platform-node/NodeFileSystem`과 `NodePath` 하위 모듈을 직접 가져온다. 전체 platform-node 진입점은 사용하지 않는 NodeRedis와 Redis SDK까지 ESM 평가하므로, 이 worker의 2초 시작 계약에는 불필요한 비용이다.
- worker 생성·모듈 로딩·첫 SQLite 검사·native extension 초기화·ready를 /tmp의 격리 preload로 계측했다. 같은 공식 Effect preview와 원래 실패한 두 파일의 두 worker 실행에서 로딩 모듈은 1,113→310개로 감소했다. 스키마 검사, cache lease, 인덱스 초기화, IPC 계약과 2초 시작 제한은 변경하지 않는다.
- 이 프로젝트는 릴리스 전 로컬 개발 환경이다. 요청된 수정은 실제 사용하는 dev 경로에 반영하며 별도 운영 배포 승인을 요구하지 않는다. 로컬 데이터 보존과 활성 모델 작업 보호는 유지한다. 재시작 전 DB의 running 기록 0개와 대상 세션 비실행 상태를 확인했다. 완료된 해시 마이그레이션을 다시 실행하지 않았다.

### release 서명과 Crypto 진단의 작업별 판정 (2026-10-11)

- release manifest의 canonical UTF-8, Ed25519 PKCS#8/SPKI PEM 키, 원문 직접 서명과 Base64 wire 계약을 보존한다. 서명을 SHA digest로 대체하지 않는다. 설치된 공식 Effect Crypto 및 NodeCrypto는 난수·UUID·SHA digest를 제공하지만 서명·검증·키 import/generation을 제공하지 않는다.
- canonical UTF-8는 TextEncoder, 서명 Base64 출력은 공식 Effect Base64.encode를 사용한다. 입력의 기존 unpadded/base64url/whitespace 허용 계약은 엄격한 Base64.decode와 다르므로 기존 디코더를 유지한다.
- TS377057은 모듈 단위 안내다. 개별 연산과 드라이버를 확인하여 판정하며 Crypto 경고 5곳 전체를 미지원으로 묶지 않는다. UUID는 지원되고, 서명·키 생성·상수시간 비교·증분 digest는 현재 서비스에 없다. 진단 억제나 다른 import 경로로 경고를 숨기지 않는다.

### 기억 정리 쿼리의 조회 범위와 API 지연 (2026-10-15)

- 백그라운드 그래프 정리도 서버와 같은 동기 SQLite 연결을 쓰므로 긴 쿼리가 provider usage와 모델 조회를 막을 수 있다. 실제 프로파일에서 이전 파일 읽기 억제 쿼리와 주제 정리 큐 조회가 병목이었다.
- 이전 읽기 탐색은 현재 결과 → 호출 → 파일 참조 인덱스 → 이전 호출 순서로 `CROSS JOIN`을 고정한다. 프로젝트의 모든 호출을 먼저 읽는 실행 계획을 피하며 원문 보존·프로젝트 경계·해시 비교 조건은 유지한다.
- 주제 정리는 후보 큐부터 순서대로 읽고 노드를 기본 키로 조회한다. 큐가 비었을 때 전체 nodes를 훑지 않는다. 진행 위치·배치 트랜잭션·벡터 제거 재시도는 유지한다.
- 같은 실제 DB의 읽기 전용 비교에서 파일 읽기 4건의 후보 조회는 1,469ms → 25ms, 빈 주제 큐 조회는 62.6ms → 0.022ms였다. 이는 쿼리 측정이다. 수정본 재시작 후 별도로 측정한 캐시 만료 usage HTTP 응답은 OpenAI 1.34초·Anthropic 0.52초였고, 캐시 적중은 약 0.09초, 모델 목록은 약 0.11초였다. 초기화가 포함된 재시작 직후 첫 usage 응답은 각각 5.52초·2.80초였다. 모두 단일 로컬 관측값이며 분포 측정은 아니다.

### 코드 탐색 MCP에 ttsc-graph를 더해 codegraph와 함께 쓴다 (2026-10-25)

- codegraph는 그대로 두고 `@ttsc/graph`를 함께 써 본다. ttsc-graph는 tree-sitter 파싱 대신 TypeScript 컴파일러가 해석한 그래프라 path alias·workspace 패키지·barrel re-export를 거친 엣지가 실제 선언에 닿고, 응답이 소스 본문 대신 이름·엣지·span만 담아 저장소 크기에 따라 커지지 않는다. 별도 색인 단계도 없다.
- 역할을 나눈다. 구조·흐름·호출·타입 관계 질문은 ttsc-graph, 고칠 코드의 원문 읽기는 본문을 돌려주는 codegraph가 맡는다.
- 그래프는 루트의 `tsconfig.graph.json` 하나로 만든다. 루트 `tsconfig.json`(nodenext)으로는 apps/agent의 확장자 없는 import와 `~/` alias가 풀리지 않는다. 같은 저장소에서 루트 설정은 867파일·엣지 58,702개, 그래프 전용 설정은 937파일·엣지 65,449개였고, route loader에서 memory-agent로 가는 호출 경로는 그래프 전용 설정에서만 이어졌다. 첫 질의는 그래프를 만드느라 약 20초, 이후 질의는 1~3초였다.
- MCP 서버는 `pnpm exec ttsc-graph`로 띄운다. 문서의 `npx -y @ttsc/graph`는 루트 `devEngines`(pnpm) 때문에 npm이 `EBADDEVENGINES`로 거부한다. `ttsc`와 `@ttsc/graph`는 서버 프로토콜이 릴리스에 묶여 있어 catalog에 같은 버전으로 고정한다.
- ttsc의 나머지 기능은 지금 쓰지 않는다. `ttsc` CLI·`ttsx`·`@ttsc/unplugin`·VS Code 확장은 `compilerOptions.plugins`의 모든 항목에 `transform`을 요구해서, apps/agent와 memory-agent의 `@effect/language-service` 항목에서 `plugin entry is missing a string "transform" field`로 멈춘다. `@ttsc/lint`·format은 oxlint·oxfmt와 겹치고, `@ttsc/evidence`는 `@ttsc/lint`를 호스트로 요구한다.

### 질문에 맞는 전용 도구를 먼저 고르게 한다 (2026-10-25)

- 배경: 코드 흐름을 묻는 대화에서 모델이 codegraph를 한 번 부른 뒤 `search_files`로 넘어갔다. 질의어(`runtime`, `server`)가 관계없는 파일을 끌어왔고, 도구 이름 `run_skill`은 코드에서 문자열일 뿐 구현은 `runSkill`에 있었다. 앱 지침은 `run_code`·`run_skill`을 이름으로 짚는데 MCP 지침은 신뢰와 승인만 말했고, 서버가 연결 때 보내는 사용 안내(instructions)는 모델에 전달되지 않았다.
- MCP 서버가 연결 handshake에서 보낸 instructions를 서버 이름으로 감싸 MCP 시스템 지침 뒤에 붙인다. 도구를 하나라도 내놓은 서버의 것만 넣고, 서버마다 8,000자에서 자른다. 매 run의 시스템 프롬프트에 들어가기 때문이다. 이 안내는 그 서버 도구의 사용법일 뿐 권한을 주지 않고 사용자 말이나 앱 규칙을 넘지 않는다고 함께 적는다. subagent도 같은 지침을 받는다.
- 작업 공간 지침에 도구 고르는 순서를 둔다. 설명이 맞는 skill이나 MCP 도구를 일반 파일 검색·읽기보다 먼저 쓰고, `search_files`는 정확한 문자열에, `read_file`은 아는 파일과 범위에 쓴다. 맞는 도구가 빗나가면 받은 이름으로 좁혀 다시 묻는다. `run_code`는 한 번 할 호출을 묶는 수단이라 도구를 바꿀 이유가 되지 않는다고 적고, `run_code` 설명도 같은 뜻으로 고친다.
- 루트 AGENTS.md의 코드 탐색 지침을 이 앱의 도구 이름(`search_files`, `read_file`, `mcp_…`)으로도 적고 질의 요령을 더한다.

### 테스트 없이 지정한 태그로 릴리스하는 수동 워크플로 (2026-11-03)

- 기존 `Release binaries`(릴리스 발행 → `vp run package` → `vp run smoke-package` → 업로드)는 그대로 둔다.
- 테스트를 거치지 않고 올릴 때는 `Release binaries without checks`(`release-without-checks.yml`)를 쓴다. `workflow_dispatch`로만 돌고, 받은 `tag`를 checkout해 darwin-arm64·win32-x64 실행 파일을 빌드한 뒤 smoke 없이 그 태그의 릴리스에 같은 이름의 압축을 `--clobber`로 올린다. 릴리스가 없는 태그는 빌드 전에 멈추고, pre-release면 prerelease 채널로 빌드한다.
- 배경: 0.1.0 발행 때 smoke의 낡은 기대값 하나가 두 플랫폼 업로드를 모두 막았다.
- 빌드·압축 단계는 두 파일에 같은 내용으로 둔다. 한쪽을 고치면 다른 쪽도 맞춘다.

### 설치는 릴리스를 내려받는 스크립트로 한다 (2026-12-03)

- `scripts/install.sh`가 최신 릴리스의 darwin-arm64 tar.gz(Windows는 win32-x64 zip)을 내려받아 같이 올라온 SHA-256으로 검증한 뒤 `~/.local/bin`(기본; 인자나 `CONTEXT_AGENT_INSTALL_DIR`로 바꿈)에 `context-agent`를 놓는다. 태그는 releases/latest API로 해석하고 `CONTEXT_AGENT_VERSION`으로 고정할 수 있다.
- 에셋 이름은 `context-agent-<태그>-<플랫폼>.<확장자>`와 그 `.sha256`으로 release.yml과 맞춘다. 태그에는 v 접두가 없다.
- brew tap·npm 채널은 두지 않는다: SEA 실행 파일+네이티브 애드온 조합은 소스 빌드가 불가하고 tap은 릴리스마다 formula 갱신이 필요하며, brew 설치분과 앱 자체 업데이트(2026-10-07)의 충돌도 피한다. tap이 필요해지면 그때 별도 저장소로 추가한다.
- curl로 내려받은 실행 파일에는 quarantine xattr이 붙지 않아 Gatekeeper 우회 절차(우클릭→열기, `xattr -d`)가 필요 없어진다.

### `--port auto`와 저장 폴더 규칙 (2026-12-09)

- `context-agent [폴더] --port auto`는 같은 저장 폴더의 `backend.lock`에 살아 있는 앱(포트 1 이상)이 있으면 그 앱에 폴더를 넘기고, 없으면 시스템이 고른 빈 포트로 앱을 띄워 그 포트를 잠금 파일에 남긴다. `--port 0`은 쓰지 않는다: 잠금 파일에서 0은 "아무것도 서빙하지 않는 CLI 소유자"라는 뜻이라 겹친다.
- `context-agent acp --port auto`는 같은 잠금 파일에서 앱의 포트를 읽어 붙는다. 앱이 없으면 기본 포트 5173이고, 패키지된 앱은 거기서 앱을 직접 띄운다(2026-12-02).
- 빈 포트는 미리 받아 두고 잠금 → 백엔드 설정 → listen 순서는 그대로 둔다. 그사이 다른 프로그램이 포트를 가져가면 지금처럼 "포트 사용 중"으로 끝나고, 띄운 쪽이 다시 시도한다.
- 실행 파일의 저장 폴더도 `--storage`, 없으면 `CONTEXT_AGENT_HOME`, 없으면 기본값이다. memory CLI와 소스 체크아웃의 서버가 이미 이 규칙이었고, 실행 파일만 `CONTEXT_AGENT_HOME`을 무시했다. `--port auto`는 앱과 acp, 그리고 앱을 띄우는 t3code 포크가 같은 잠금 파일을 봐야 해서 맞췄다.
- 이유: t3code 포크가 앱을 직접 띄우고 붙을 때 사용자의 포트(5173 등)를 차지하지 않고, 이미 떠 있는 앱(개발 서버 포함)이 있으면 그 앱에 붙기 위해서다.
- 개발 서버에서는 잠금 파일에 안정 백엔드의 포트(5180)가 적힌다. 그런데 백엔드는 build id 헤더 없는 `/api` 변경 요청을 409로 거절해서, 잠금 파일로 찾아 붙은 프로그램(t3code, `acp --port auto`, 폴더를 넘기는 두 번째 실행)의 POST가 막혔다. 그래서 build id 검사는 페이지가 보낸 요청에만 한다. 브라우저는 페이지 스크립트의 모든 요청에 `Origin`이나 `Sec-Fetch-Site`를 붙이므로, 둘 다 없고 헤더도 없는 요청은 이 백엔드의 build id를 낸 것으로 본다. 오래된 탭은 헤더가 있든 없든 여전히 막힌다. 프로그램은 오래된 프론트엔드 번들을 들고 있지 않아서 이 검사가 지키려는 대상이 아니다.

### React Router typegen 산출물은 워크트리마다 스킬로 재생성 (2026-11-13)

- apps/agent의 route module 타입(`import type { Route } from "./+types/*"`)은 `react-router typegen`이 `.react-router/` 아래에 만드는 gitignored 로컬 빌드 산물이다. 저장소에 없으므로 새 checkout이나 검증 워크트리에서는 `vp check`(tsc) 전에 다시 생성해야 하고, 없으면 tsc가 그 import를 TS2307로 실패한다.
- 설치된 React Router 8.4.0은 라우트 타입을 선언 파일이 아니라 `.ts`로 앱 디렉터리 구조를 미러링해 쓴다: `.react-router/types/app/+types/<route>.ts`와 요약 `.react-router/types/+routes.ts`, 그리고 `.react-router/types/+server-build.d.ts`. 이전 버전의 `.react-router/types/+types/root.d.ts` 같은 배치는 이 버전의 산출물이 아니다. `tsconfig.json`의 `include`(`.react-router/types/**/*`)와 `rootDirs`는 이미 이 배치를 가리키므로 설정 변경은 없다.
- 재생성은 저장한 코드 스킬 `react-router-typegen`(apps/agent에서 `react-router typegen`을 돌리고 산출물을 나열한다)으로 한다. dev 서버와 `vp run agent#typecheck`도 같은 명령을 돌리므로 산출물 형태가 바뀌면 스킬과 typecheck 태스크를 함께 맞춘다.

## 테스트

### 테스트의 고정 대기 줄이기 (2026-09-29)

- 채팅 실행, 큐 전달, 보관 테스트의 가짜 provider가 완료를 기다리는 데 쓰던 2초와 700ms 지연을 테스트가 직접 여는 게이트로 바꾼다. 취소나 서비스 종료 시에는 실제 TanStack 요청의 abort signal로 게이트를 풀어, 시간 경과 없이 해당 경로를 검증한다.
- 큐 취소 후 클라이언트 로딩이 끝나는지 확인하는 한 사례는 게이트로 바꾸면 기존 스트림 종료 계약을 확인할 수 없어 고정 지연을 유지한다. 측정된 느린 사례는 서로 다른 동작을 검증하므로 테스트 삭제나 파일 격리 해제는 하지 않는다.
- ACP의 취소와 세션 재생은 서로 다른 계약인데 한 테스트에 묶여 5초 제한에 가까웠다. 둘을 분리하고 취소 사례에만 10초 제한을 둔다. 가짜 응답 게이트로 바꾸면 ACP 클라이언트의 스트림 종료를 확인할 수 없어 해당 지연은 유지한다.
- 1,000개 작업을 만드는 Work Trace 성능 테스트는 병렬 실행 부하에서 바깥쪽 5초 제한을 넘었다. 바깥쪽 제한만 10초로 늘리고, 실제 투영 구간의 1초 성능 기준은 유지한다.
- 변경 전 `memory-agent` 전체 테스트는 79개 파일, 559개 통과에 54.43초였다. 변경 후 통과 실행은 현재 작업트리의 추가 테스트를 포함해 38.78초와 48.43초(80개 파일, 최종 567개 통과)였다. 중간 실행은 시스템 부하와 두 시간 제한 실패로 53.09초, 59.70초까지 흔들렸다. 직접 바꾼 세 파일의 테스트 본문은 처음 측정한 약 21.8초에서 약 7.3초로 줄었다.

### Work Trace 투영 성능 테스트 준비 (2026-09-30)

- 1,000개 작업의 조회 성능을 검증할 때 준비용 작업 삽입은 하나의 바깥쪽 트랜잭션으로 묶는다. 투영 측정 구간과 1초 기준은 그대로 유지하고, 이 테스트에서 작업 1건씩 영속화하는 비용은 측정하지 않는다.

### 취소 재전송과 비동기 테스트 대기 (2026-09-30)

- 클라이언트가 이미 중단된 `runId`로 POST를 다시 보내면 같은 실행의 스트림을 처음부터 재생한다. 취소된 사용자 요청을 새 실행으로 처리해 모델을 다시 부르지 않는다.
- 테스트용 모델 어댑터는 TanStack이 전달하는 요청의 abort signal로 지연을 끝낸다. 큐와 ACP 취소 검사는 고정된 2초 응답을 기다리지 않고 테스트 게이트와 실제 취소 신호로 검증한다.
- 비동기 하위 에이전트 검사의 700ms·2초 모의 응답도 테스트가 필요한 시점에 여는 게이트로 바꾼다. 부모 실행 중, 자식 완료, 취소와 재시작의 순서는 각 사례가 명시적으로 확인한다.

### Vitest 테스트 격리와 비동기 검증 (2026-10-04)

- 테스트의 상태 전이 대기는 `expect.poll`로 확인하고 제한 시간 안에 조건을 만족하지 못하면 실패시킨다. 실제 서버·프로세스 종료를 검증하는 테스트의 실행 환경은 유지한다.
- 병렬 실행은 두 작업이 완료 gate 해제 전에 모두 시작되는지 검증한다. 벽시계 실행 시간으로 병렬성을 판정하지 않는다.
- 환경변수 대체는 `vi.stubEnv`와 `vi.unstubAllEnvs`로 원래 값을 복구한다. Vitest 5의 테스트별 mock 호출 기록 초기화를 사용하고 이전 테스트의 호출 기록에 의존하지 않는다.

### 테스트의 Effect 진단 억제 제거 기준 (2026-10-07)

- Effect 서비스·Schema를 검증하는 테스트는 `@effect/vitest`에서 Effect를 직접 실행한다. 기존 fixture가 소유한 ManagedRuntime의 Context를 받아 서비스를 조회하고, 테스트 내부의 반복 `runPromise` 진입을 없앤다. fixture의 기존 자원 정리 계약은 유지한다.
- Schema 검증은 Effect 디코더로 실행하며, 기대하는 typed failure는 `Effect.flip`으로 검증한다. SDK AsyncIterable은 Stream으로 소비하고 오류 원인을 보존한다. Promise를 요구하는 즉시 값 콜백은 SDK 경계에서만 `Promise.resolve`로 반환한다.
- 진단 억제는 원인을 수정하거나 이미 원인이 사라졌음을 검증한 뒤 제거한다. 억제를 다른 위치로 옮기거나 설정을 약화하지 않는다. 프로세스·브라우저·외부 SDK의 호출 계약 또는 동기 fixture API 변경이 필요한 항목은 별도로 설계한다.
- SDK 테스트의 AbortController는 `SdkCancellations`를 통해 테스트 Scope에 연결한다. Promise 배리어와 네이티브 종료 이벤트는 `Deferred`로 기다리고, 병렬 테스트는 Effect의 동시성을 명시한다. ScriptedTextAdapter는 응답 함수·외부 Promise·지연을 Stream의 Fiber에서 기다리고 `Stream.toAsyncIterable`로 SDK에 전달한다. iterator 종료는 대기 Fiber를 중단하며, 원래 rejection과 실패 전에 전달한 청크를 유지한다.
- 공통 `testRuntime` fixture는 테스트 Scope가 임시 디렉터리와 모든 재시작 런타임을 소유한다. 파일 I/O는 `FileSystem`·`Path` 서비스로 수행하고 초기화 Fiber도 해당 Scope에 연결한다. 런타임 재시작은 저장소 Scope를 닫지 않으며, 테스트 종료 시 초기화 중단·런타임 해제·디렉터리 제거 순서를 유지한다. SDK 클라이언트 상태를 기다리는 테스트는 Effect의 반복과 시간 제한을 사용하고 클라이언트를 Scope에서 해제한다.
- scripted responder와 테스트 배리어는 요구 서비스가 없는 Effect도 받을 수 있다. 공통 `turnGate`는 Deferred로 만들고 스트림의 실행 Fiber에서 직접 기다린다. 기존 Promise 응답·대기 계약은 유지하며, 의도적으로 취소를 무시하는 네이티브 SDK·서브프로세스 실험은 해당 경계에서만 Promise로 실행한다. Effect 대기는 취소 시 정리를 마친 뒤 SDK 스트림을 종료한다.
- 원인 수정의 검증은 `vp run typecheck`로 앱·memory-agent·utils와 서버 테스트용 프로젝트를 모두 검사한다. Vite Task는 병렬 실행 중에도 다른 패키지의 진단 실패로 앱 작업을 중단할 수 있으므로 각 검사 결과를 모은 뒤 최종 실패를 반환한다. 앱의 `tsc`가 경고로 중단되어도 서버 테스트용 프로젝트를 검사한다.

### 모듈 모킹 없이 테스트 의존성 구성 (2026-10-07)

- 테스트는 `vi.mock`으로 모듈 그래프를 바꾸지 않는다. HTTP 클라이언트와 서버 핸들러는 생성 함수로 전송 함수와 Effect 런타임을 주입한다.
- Goal 워커의 소스 경로와 생성 관찰자는 런타임의 `GoalWorkerConfiguration`으로 구성한다. SQLite 생성 함수는 Database Layer에서 주입하고, 파일 캡처 경쟁은 캡처 읽기 함수를 주입해 재현한다. 실제 워커·SQLite와 종료·재시작 검증은 유지한다.

### 테스트의 Fiber와 네이티브 SDK 게이트 (2026-10-07)

- Effect 테스트가 시작하는 조회·스트림 소비 Fiber는 해당 테스트 Scope에 연결한다. 동시 조회의 시작 순서가 계약인 경우 `startImmediately`로 기존 순서를 보존한다.
- SDK가 요구하는 안정적인 Promise 대기값은 Deferred와 캡처한 실행 컨텍스트로 제공한다. Scope 종료 때 대기 Fiber를 정리하고, 공유 조회의 소비자 취소·소유자 취소·늦은 결과 차단을 실제 서비스로 검증한다.
- Effect의 Scope 신호와 호출 Fiber의 취소 신호를 구분한다. 취소 가능한 네이티브 명령에는 `Effect.tryPromise`의 신호를 전달하고, Promise가 종료될 때까지 기다린 뒤 임시 파일을 제거한다.
- 실제 stdio·별도 Node 프로세스·Ed25519 PEM 키 생성처럼 SDK 또는 플랫폼 API가 필요한 경계는 명시적으로 유지한다. 진단 억제 주석이나 진단 수준 하향으로 감추지 않는다.
- 실행 종료 후 큐와 새 Goal 요청을 정리하는 작업도 실행의 해제 Effect가 기다린다. `ended` 신호는 이 정리가 끝난 뒤 완료하여, SQLite와 이벤트 서비스를 닫은 뒤 미처리 Promise가 남지 않게 한다.
- 서비스 Scope 종료는 SDK에 `service_shutdown` 사유를 먼저 전달한 뒤 생산 Fiber를 중단한다. 완료한 실행은 중단하지 않으며, 종료 당시 진행 중인 실행은 `failed/server_restarted`로 남긴다. 사용자의 명시적 취소는 기존 `aborted` 의미를 유지한다.

### SQLite lock regression coverage (2026-10-10)

- Keep the original subagent parent-cancellation and restart-recovery integration test. It exercises the production memory-agent Layer with a real temporary SQLite database and fake providers; it is not a Rust implementation-only test.
- Evaluate the Node SQLite API-table bridge with an offline, locked Cargo build in a temporary target directory. Test-only module resolution selects the temporary addon without replacing the checkout addon or restarting a user's server. The final Mac SEA package passed startup/core APIs/reopen/exit-0 checks outside the checkout without Node/compiler on PATH; unpacked artifact search/Goal regressions also passed. Windows packaging remains a CI verification item, and no installation or deployment is implied.
- Preserve SQLite locking and WAL visibility. Diagnostic stress coverage supplements actual MemorySearch and runtime reopen coverage rather than replacing that contract with bundled-Rust unit tests.

### 목적별 테스트 구조와 Effect 테스트 환경 (2026-10-11)

- 테스트는 목적에 따라 나눈다. 외부 자원 없이 한 모듈의 로직을 검증하는 unit 테스트는 `src/**`의 모듈 옆에 두고, 실제 에이전트 준비가 필요한 테스트는 `tests/<기능>/` 기능 슬라이스에 모은다. 실제 프로세스·OS 자원을 다루는 테스트는 별도 슬라이스로 분리한다.
- 기능 슬라이스는 `tests/support/test-env.ts`의 `TestEnv` Layer를 쓴다. 임시 저장소, 프로젝트, 세션을 가진 실제 에이전트를 Layer로 제공하고 에이전트 서비스를 테스트에서 직접 `yield*`한다. 재시작은 `TestEnv.reopen`이 이전 에이전트의 Scope를 닫은 뒤 같은 저장소로 다시 열고, 그 뒤의 서비스는 `TestEnv.use`로 얻는다.
- 슬라이스는 `testAgent()` 블록마다 에이전트 하나를 공유하고, 각 테스트는 새 세션으로 상태를 격리한다. 데이터베이스 전체에 영향을 주는 테스트(트리거 추가 등)는 자기 블록을 따로 둔다. 저장 시각과 lease를 검증하므로 블록은 실제 Clock을 쓴다.
- 테스트 안에서 `Effect.provide(layer)`, `Layer.build`, `ManagedRuntime`, `Effect.runPromise`로 런타임을 직접 다루지 않는다. 다른 Layer 구성이 필요하면 `@effect/vitest`의 `layer(...)` 블록을 진입점으로 둔다. 이전 Promise 기반 `testRuntime()`은 모든 사용처를 옮긴 뒤 제거했다(2026-10-12).
- 버그 수정마다 회귀 테스트 파일을 새로 만들지 않는다. 해당 기능 슬라이스에 계약 단위로 추가하고, 같은 계약을 중복 검증하거나 타입으로 이미 보장되는 테스트는 합치거나 지운다.

### 테스트로 두지 않는 것과 메모리 엔진 테스트 분리 (2026-11-03)

- 다음만 확인하는 테스트는 두지 않는다.
  - 타입이 이미 보장하는 것: 오류 class가 시그니처에 있는 `mapError` 라벨, 상수 표 되읽기.
  - Effect가 보장하는 동작: Scope·`acquireRelease` 해제, 인터럽트 전파, Deferred·Queue·Semaphore, timeout·Schedule, Layer override가 받은 값을 돌려주는 것, 사용자 변환이 없는 Schema decode, `Function.dual` 형태.
  - 고정 prompt 문구와 로그 문구의 일치.
  - 다른 테스트와 같은 계약.
  - 테스트용 fake·fixture·eval 자체의 동작.
  - 제품 코드가 부르지 않는 경로.
- 우리 코드가 그 위에 얹은 논리는 남긴다. 사용자 변환, 우리 서비스 사이의 순서, 고친 회귀가 그 예다. 출시한 릴리스(0.0.12부터)의 schema나 dump에서 시작하는 마이그레이션 테스트도 남긴다.
- memory-agent에 Vitest `engine` 프로젝트를 둔다. 대상은 메모리 엔진 내부다: native search owner·worker, vector index와 복구, 임베딩 모델, 순위 상수, SQLite lock.
  - 파일 위치: `src/memory/native-search/**`, `src/memory/embedding/**`, `src/memory/search.test.ts`와 `tests/engine/**`.
  - 기본 `test` task는 `unit`·`feature`만 돌리고, 엔진은 `vp run memory-agent#test:engine`으로 따로 돌린다.
  - 앱이 메모리를 쓰는 동작(무엇을 기록하고 검색·도구가 모델에 무엇을 돌려주는지)은 `feature`에 남긴다.
- 결과: memory-agent 214파일·1,274테스트(96.7초)가 unit 180 + feature 938 테스트와 engine 73 테스트로 바뀌었다.
- `unit`·`feature`는 `isolate: false`로 워커마다 모듈 그래프 하나를 함께 쓴다. 파일마다 다시 import하는 데 실행 시간의 약 3분의 1이 들었다(85.5초 → 56.0초).
  - 이 두 프로젝트의 테스트는 바꾼 spy·env를 그 테스트 안에서 되돌린다. 테스트 사이에 남는 모듈 상태에 기대지 않는다.
  - `engine`은 파일 전체에서 모듈 export를 바꾸는 테스트가 있어 격리를 유지한다.
- 테스트만 부르던 제품 코드는 테스트와 함께 지운다. 동작이 실제로 일어나면 테스트를 제품 경로로 옮긴다. 손으로 쓴 SQL이나 테스트 전용 옵션으로 만든 상태는 쓰지 않는다. 2026-11-03에 지운 경로는 다음과 같다.
  - 채팅 도구의 직접 `startNewGoal`. 제품의 도구 호출은 늘 run id를 넘겨 요청 경로로 간다.
  - 이미지 라우터의 fixed 모드, 품질·속도·비용 선호와 `allowUnknownCost`. 라우터는 늘 balanced 가중치로 고른다.
  - 연결된 적 없는 `HistoryProjectionPublisher`와 projection rollback SQL, 0.0.14 이후 나올 수 없는 소수 ordinal 복구.
  - 0.0.12 이전에만 있던 Goal `ready`·`confirmed`, Plan `approved` 상태 읽기.
  - MCP 규칙 출처. 제품이 만든 적 없고 저장하지 않는다.
  - 0.0.11부터 queue id가 있으므로 id 없는 옛 turn을 텍스트로 맞추던 경로.
  - `ReportDelivery`의 `allowLoopback`, `executionAdmission` 레이어 옵션, legacy owner RPC fingerprint 변환, `PersistedQueueItems.deadLetters`, `CardAttempts.awaitOutcome`.
  - `ProviderToolRuntime.execute`와 `ProviderToolPolicy.revalidateExecution`. provider 도구는 provider가 실행하고, 앱은 노출(`expose`)과 모델 도구 만들기(`compose`)만 한다. 실행 전 재검증이 쓰던 승인 상태, 작업 공간 경로·환경 변수·자원 한도 검사, 사용량·비용 정규화와 그 오류들도 함께 지웠다. 신뢰 sandbox 설정은 노출을 정하는 `isolatedCompute`·`isolatedDesktop`만 남긴다.
- 시작 sweep의 `report` 모드는 테스트만 쓰지만 남긴다. 판정이 틀렸을 때 되돌리는 스위치로 둔 결정(2026-10-29)을 따른다.

## BTW 별도 질문 채팅 (2026-10-12)

- BTW는 메인 세션에 영구히 묶인 별도 스레드(`btw_threads`)다. 일반 `sessions` 행이 아니므로 모드 전환 API가 없고, 부모 세션·생성 시각은 트리거로 불변이다. 부모 세션을 삭제하면 BTW도 FK cascade로 함께 지워진다.
- 참조 범위: 매 요청 시점의 최신 메인 대화(user/assistant 노드, 최신부터 24,000자, 메시지당 4,000자 상한, 노드 ID 포함)와 같은 프로젝트의 기억만 읽는다. 교차 프로젝트 기억은 BTW에서 검색하지 않는다. BTW 내용은 메인 대화로 역병합하지 않는다.
- 도구 allowlist는 `find_memory`·`read_evidence`·`trace_evidence`(같은 프로젝트, 실행 바인딩 없음: 검색·사용 기록이나 승격을 남기지 않음)뿐이다. 서버는 이 목록만 구성하고, 미들웨어가 요청 단계에서 다른 도구를 제거하며 다른 이름의 호출은 실행하지 않고 거부한다. 요청 본문의 도구 정의는 반영하지 않는다. 쓰기·승격·워크플로·파일·셸·하위 실행·MCP·웹 도구는 제공하지 않는다.
- BTW의 질문·답변·도구 호출·도구 결과는 `btw_threads.messages`에만 저장한다. nodes·FTS·벡터·형태소·해석 작업·기억 승격·API 사용 장부·chat_runs에 쓰지 않으므로 백그라운드 pending 인덱싱과 재시작 후에도 검색·해석 대상이 될 수 없다. 기록·인덱싱·해석·요약 미들웨어는 BTW 실행에 붙이지 않는다.
- 이미지는 `btw_attachments`로 스레드에 연결해 보존한다. 고아 첨부 정리는 노드와 BTW 참조가 모두 없을 때만 파일을 지운다. 이 표에는 attachments FK를 두지 않는다: 이전 릴리스의 고아 정리가 FK 위반으로 시작에 실패하지 않게 하고, 그 경우 BTW 전용 이미지가 먼저 지워지는 쪽으로 실패한다.
- 명시적 삭제는 실행 중인 답변을 먼저 중단·종료 대기한 뒤 스레드 행 하나를 지워(메시지·도구 전사 포함, 첨부 연결은 cascade) 한 트랜잭션으로 끝내고, 그다음 더 이상 참조되지 않는 이미지 파일을 지운다. 파일 정리가 실패해도 활성 DB에는 참조가 남지 않으며 다음 고아 정리가 파일을 지운다. SQLite 여유 페이지·WAL·백업·외부 모델 제공자 기록의 소거는 보장하지 않으며 UI에 그대로 안내한다.
- 호환성·롤백: 추가 마이그레이션 하나로 새 표 두 개만 만든다. 기존 세션·노드는 백필하지 않는다. 이 단계를 모르는 이전 릴리스로 롤백하면 BTW 표를 읽지 않으므로 BTW 대화가 세션 목록에 나타나거나 색인되지 않는다. `user_version`은 낮추지 않는다.
- 패널 입력은 텍스트만 받는다. 서버 경로는 이미지 첨부의 연결·삭제 정리를 지원하지만 BTW 작성기에는 첨부 UI를 두지 않았다. 패널을 닫으면 열려 있던 BTW 선택을 지워 다른 대화에서 이전 BTW가 열리지 않게 하고, 목록에서 다시 연다.
- 검증은 실제 API 라우트와 런타임 Layer를 임시 저장소·메모리 비밀 저장소·스크립트 모델로 실행하는 테스트와 Chromium 컴포넌트 테스트로 한다. 현재 dev 실행은 저장소를 옮겨도 OS 키체인 서비스를 전역으로 읽으므로 사용하지 않았다.

## Node builtin을 설치본 Effect API로 교체하는 기준 (2026-10-12)

- 설치본 `effect`·`@effect/platform-node`에 같은 동작의 API가 있으면 Node builtin 대신 쓴다. 판단은 설치된 `src`로
  하고, 동작(정밀도, 동기성, 종료·신호 계약, 테스트 단언)이 하나라도 달라지면 바꾸지 않고 부족한 API를 기록한다.
- 이번에 바꾼 곳: 테스트 HTTP 서버 3곳(`NodeHttpServer.layerTest`), OAuth 하네스 UUID(`Crypto.randomUUIDv4`),
  io-range 테스트의 경로 stat·`/dev/fd` 목록(FileSystem).
- 남긴 곳과 이유: `text.ts` no-follow 페이지 읽기(ns ctime/mtime stamp), 셸·프로세스 트리 종료(동기 kill, 신호 이름,
  Windows verbatim 인자, pipe abandonment), io-range의 descriptor 번호 fstat, owner-workflow-engine의 encoded
  채널(래핑 시 finalizer·compensation cause가 바뀌고, Activity R 축소는 거짓 타입). 나머지 sync fence, Ed25519,
  `timingSafeEqual`, 운영 http factory, posix glob은 대응 API가 없다. 근거 표는 `docs/efx11-12-verification.md`.
- 진단을 없애려고 억제·severity 변경·타입 단언을 쓰지 않는다. Effect 업그레이드 때 이 목록을 다시 대조한다.

## 남은 Node builtin 2차 전환 (2026-10-12)

- 사용자 결정: lstat·SHA-256·Ed25519·`timingSafeEqual`을 동작·보안 계약을 유지하는 범위에서 없앤다. sync fence,
  posix glob, 운영 http factory, child_process, owner-workflow-engine은 대상이 아니다.
- release 서명은 런타임 표준 WebCrypto(`crypto.subtle` Ed25519)를 `Effect.tryPromise`와 typed error로 쓴다. 앞 절의
  "Ed25519 대응 API 없음"은 effect Crypto만 본 판단이었다. 키는 계속 SPKI·PKCS#8 PEM이고 서명 바이트가 같으며 기존
  node:crypto 서명이 검증된다. trust anchor 자리의 private key PEM·인증서는 더 이상 받지 않는다.
- 상수시간 비교는 TypeScript로 쓴다(길이가 다르면 false, 같으면 전 바이트 XOR 누적). 입력이 메모리에 다 있거나 기존
  상한(텍스트 2 MiB)이 있는 SHA-256은 `Crypto.digest`로, 상한 없는 패키지 manifest 해시는 증분 `createHash`로 둔다.
- lstat은 `readLink`(성공=링크) + reason `Unknown`(EINVAL)일 때 `FileSystem.stat`으로 대체한다. `open(noFollow)`는
  Windows 미지원·FIFO 블록·무권한 EACCES로 계약이 달라 쓰지 않는다. 두 호출 사이 교체 시 링크 대상으로 분류되는
  race 차이는 받아들이되(코디네이터 결정) 이후 사용이 별도로 보호되거나 자체 출력인 skills·패키지 스크립트에만
  적용한다. `paths.ts`는 동기 검사라 lstat을 유지한다.
- 갱신(2026-10-12): `listing.ts`도 import 제거를 시도했으나 설치본 `readDirectory`는 전체 이름 배열만 주고 디렉터리
  스트림이 없어, `walkLimit`에서 멈추는 `opendir` walk의 디렉터리당 메모리 상한(30만 항목 실측 +11 MB 대 +68 MB,
  6.0초 대 0.86초)과 부분 읽기 계약이 깨진다. `opendir`·`lstat`을 유지한다.
- 근거 표는 `docs/efx11-12-verification.md` "Node builtin 경계 2차 전환"에 있다.

## 조회 시점의 구조화된 기억 근거 (2026-10-15)

- `read_evidence`는 기존 원문 페이지·메타데이터에 `evidenceContext`를 추가한다. 원문을 요약으로 대체하거나 새 사실을 저장하지 않고, 기존 Nodes·Graph·Interpretations로 출처와 정정/철회 관계를 함께 읽는다. 검색 후보·순위·도구 목록·승격 계약은 유지한다.
- 원문과 발췌에는 UTF-16 위치와 이어 읽기 위치를 붙인다. 부가 원문은 출처 최대 4개, 변경 최대 8개, 각각 최대 600자로 제한한다. 직접 적용된 변경을 우선하며 잘린 개수를 표시한다. 판정은 잘리기 전 관계 전체를 사용하고, 미확정 변경 존재 여부도 별도로 표시한다. 이 상한은 반환 텍스트에 대한 것이며 DB 조회량이나 모델 토큰 수의 상한은 아니다.
- `recorded_change`는 읽은 노드 자체, `context_changed`는 원인 노드에 적용된 관계가 있음을 뜻한다. `unresolved`는 미확정 관계만, `no_recorded_change`는 발견된 적격 관계가 없음을 뜻한다. `untraced`는 그래프에서 출처를 추적할 수 없는 경우다. 어느 값도 현재 사실의 유효성을 인증하지 않는다.
- 정정/철회는 대상과 같은 프로젝트의 더 나중 사용자 노드만 근거로 삼는다. `applied`도 자동 해석이 적용되었다는 뜻이며 사용자 확인과 같지 않다. 대체 원문 자체의 추가 정정은 그 원문을 다시 읽어 확인한다. 기록 시각과 사실의 적용 시점을 구분하고, 조건·예외는 원문에서 확인한다.
- 현재 프로젝트·교차 검색 제외 설정을 원문·출처·변경에 적용한다. 허용되지 않은 중간 출처에서 추적을 멈추고 `provenanceScopeLimited`를 표시한다. BTW도 기존의 프로젝트 한정 범위를 유지한다. 저장소 읽기 실패는 `EvidenceReadFailed/StorageRead`로 반환하며 변경 없음으로 바꾸지 않는다. typed error로 바꾸는 범위는 SQLite 읽기 호출로 한정하고 실패 단계(`scope`·`source`·`trace`·`pending_changes`)만 남긴다. 원래 예외는 경로·행 내용을 담을 수 있어 오류에 싣지 않는다. 판정·조립 코드의 결함은 defect로 남긴다.
- 같은 출처·대상·관계가 이미 적용되었으면 남아 있는 unconfirmed 해석은 미확정 변경으로 세지 않는다.
- 정정 근거 필터(같은 프로젝트·더 나중 사용자 노드)는 `read_evidence`에만 적용한다. `find_memory`의 `supersededBy`와 `trace_evidence`의 `challengedBy`는 기존처럼 필터 없이 관계를 보여 주므로 두 도구와 `read_evidence`의 판정이 다를 수 있다. 판정 규칙의 통합은 후속 작업으로 남긴다. (2026-10-16 "기억 변경 판정 규칙 통합"에서 통합함)
- 이후 읽기로 대체된 `tool_result`는 그래프에서 제외되므로 원문은 읽히지만 `untraced`로 표시된다. 대체 여부를 별도 상태로 구분하려면 Graph 추적 API를 바꿔야 하므로 이번 단계에서는 유지한다. (2026-10-16 "기억 변경 판정 규칙 통합"에서 변경함)
- 이번 단계는 근거 전달 계약을 실제 저장소 테스트로 검증한다. 모델의 최종 답변 정확도 향상이나 철회된 근거의 사용 차단을 입증한 것은 아니다. 모델·검색 후보·토큰 예산을 고정한 답변 정확도/필수 근거 포함률/철회 근거 사용률 비교는 별도 평가가 필요하다. 그 파일럿 결과는 아래 "구조화 기억 읽기 파일럿 평가 (2026-10-15)"에 있다.

## 사이드바 하단 계정 전환기 (2026-10-12)

- 사용 중인 계정은 사이드바 맨 아래에 공급자 표시·이름·한도 게이지로 보이고, 누르면 ChatGPT·Claude 프로필과 OpenAI 호환
  설정을 한 목록에서 고른다. 항목마다 공급자 이름을 함께 보인다.
- 사용 중인 계정은 모델 선택의 공급자에서 선택된 프로필이다. 다른 공급자의 계정으로 바꾸면 그 공급자의 기본 모델을
  함께 선택한다. 모델 선택이 하나라서, 모델을 남겨 두면 표시된 계정과 실제로 실행되는 계정이 달라지기 때문이다.
- 계정 추가·이름 변경·해제·연결 해제는 전환 메뉴의 "계정 추가·관리" 대화상자로 옮기고, 위쪽 패널은 모델 설정만 둔다.
- 개정(2026-10-13, 사용자 결정): 전환기 버튼과 메뉴 항목은 "공급자 · 이름"을 한 줄로 보인다. 계정 관리는 전환기 옆
  설정 버튼이 여는 Sheet에서 모든 공급자의 프로필을 한 목록으로 보여 주고, 행마다 이름 변경·로그아웃, 목록 아래에서
  공급자를 골라 계정을 추가한다. 공급자를 먼저 골라야 그 계정 목록이 보이던 선택 상자는 없앤다. 전환은 전환기에서만
  한다. "사용 중" 표시는 모델 선택의 공급자에서 선택된 프로필 하나에만 붙인다.
- 개정(2026-10-13, 사용자 결정, Orca의 사용량 메뉴·계정 화면 참고): 전환기 행은 아이콘·"공급자 · 이름"·가장 많이
  쓴 창의 초기화까지 남은 시간(`3d 8h 7m`)과 사용률만 한 줄로 보이고, 창별 막대는 관리 Sheet에 둔다. Sheet는
  공급자 섹션마다 제목·설명·"계정 추가" 버튼을 두고, 계정 카드에 이름·조회 시각과 "이름 변경"·"로그아웃" 버튼,
  창마다 이름·막대·"N% 사용"·"… 후 초기화"를 보인다. 공급자 아이콘은 ChatGPT에 Codex, Claude에 Claude 로고
  (lobe-icons의 MIT SVG를 앱 자산으로 복사, 패키지 의존성 없음), OpenAI 호환에는 lucide `CpuIcon`을 쓴다.

## main 타입 검사와 미지원 Effect 경계 (2026-10-15)

- 사용자 결정: TypeScript·Effect error와 지원 API로 고칠 수 있는 warning은 코드에서 수정한다.
  설치본에 동등한 API가 없는 warning은 의존성 patch를 추가하지 않고 남겨 보고한다.
  warning도 실패시키는 검사 정책은 유지한다. 상세 목록은 [검증 기록](main-typecheck-2026-10-15.md)을 따른다.
- Provider retry의 durable wait 실패는 취소로 변환하지 않고 실제 typed error를 전파한다.
- uncertain run 승인은 SQLite의 동기 read/compare/write transaction을 유지하면서 Schema Result를
  Effect 오류 채널로 연결한다. 승인 목록이 바뀌었거나 검증·저장에 실패하면 승인하지 않는다.

## 구조화 기억 읽기 파일럿 평가 (2026-10-15)

- 실제 설정 모델로 고정 후보 8개를 2회씩 비교한다. 기존 읽기, 기존 읽기+추적, 구조화 읽기를 구분하고
  정답률과 필수 근거 구절 포함률·인용률을 별도로 기록한다. 기본 명령은 dry-run이며 `--live`에서만 호출한다.
- 사용자 저장소는 선택한 모델·프로필 확인에만 사용하고 합성 사례는 임시 저장소에서 실행한다.
  출력에는 합성 원문·답변·점수를 남기되 인증 정보와 프로필 ID는 남기지 않는다.
- 입력 토큰 상한은 같지만 실제 근거량은 다르다. 이번 정답률 차이는 긴 발췌에서 발생했으므로
  구조 자체의 인과 효과나 전체 에이전트 정확도 개선으로 해석하지 않는다.
  [실측 결과와 한계](structured-memory-benchmark-2026-10-15.md)를 함께 보고한다.
- 사용자 제안에 따라 질문 시각, 후속 근거 조회, 동일 정보의 JSON/문장 표현을 분리한 추가 평가를 둔다.
  후속 조회는 평가기가 강제하며 제품의 자동 조회 정책으로 도입하지 않는다. 해당 8개 사례에서는
  질문 시각 추가가 후속 철회 실패를 해결하지 않았고, 후속 조회를 하면 두 표현 모두 맞혔다.
  [추가 비교](structured-memory-ablation-2026-10-15.md)의 결과를 구조의 일반적 충분성으로 확대하지 않는다.

## 기억 변경 판정 규칙 통합 (2026-10-16)

- 정정/철회 근거는 `find_memory`·`trace_evidence`·`read_evidence` 모두 같은 규칙으로 판정한다. 대상과 같은 프로젝트의 더 나중 사용자 노드만 인정한다. 규칙은 `memory/changes.ts`의 `isChangeAuthority`와 같은 조건의 SQL 조각 하나로 둔다.
- `find_memory`의 `supersededBy`·`unconfirmedChallenges`도 이 규칙을 따른다. 같은 출처·대상·관계가 이미 적용된 unconfirmed 해석은 세지 않는다. 검색 후보와 순위는 바꾸지 않는다.
- `trace_evidence`도 `read_evidence`처럼 허용되지 않은 중간 출처에서 추적을 멈춘다. 숨겨진 상위 출처나 그 정정은 노출하지 않는다. 출력 형식은 유지하며 저장소 읽기 실패는 `EvidenceReadFailed/StorageRead`로 반환한다.
- Graph 추적은 시작 노드가 이후 읽기로 대체된 `tool_result`여도 출처를 따라간다. 그래프 탐색·검색에서는 계속 제외한다. 대체된 읽기 결과는 `untraced` 대신 실제 출처와 변경 판정을 받는다.
- `find_memory`·`trace_evidence`도 도구 호출의 abort signal을 Effect 실행에 연결한다.

## 검색 결과의 최신 근거 포인터 (2026-10-16)

- `find_memory` 결과를 마지막 근거로 바꾸지 않는다. 각 결과에 정정/철회 사슬이 끝나는 곳(`latest`)을 덧붙이고 검색 후보와 순위는 유지한다. 정정은 자동 해석이라 결과를 바꾸면 잘못된 정정이 원문을 가리고 이력 질문에 답할 수 없기 때문이다.
- 사슬은 `isChangeAuthority`를 만족하는 applied 관계만 따라가며 순환과 깊이 6에서 멈춘다. `latest`는 `unchanged`·`changed`(끝 하나)·`branched`(끝 여럿)로 구분하고 `unconfirmedAfter`·`truncated`를 함께 표시한다.
- 한 사실은 한 시점에 값이 하나이므로 `branched`는 이상 신호로 다룬다. 잘못된 대상 연결·여러 사실을 담은 메시지·실제 모순 중 무엇인지는 원문으로만 알 수 있어 하나를 고르지 않고 각 끝에 기록 순서(`recordedRank`)를 붙인다.
- 같은 사실의 갈라짐은 해석이 정정을 사슬 끝이 아닌 원래 노드에 연결해 생길 가능성이 크다. 쓰기 시점에 대상을 사슬 끝으로 보정하는 작업은 별도로 진행한다.
- 탐색은 `memory/latest.ts`의 Effect로 작성하고 저장소 읽기는 `MemorySearch`가 `NativeMemorySearchFailed`로 변환해 주입한다.
- 근거: 12개 합성 사례 72회 실측에서 정답률 원문만 75%, latest 95.8%, 강제 1단계 후속 조회 83.3% (`docs/latest-evidence-pointer-2026-10-16.md`).

## 기록 이관의 입력 경계 강화 (2026-10-17)

- Codex `.jsonl.zst` 기록은 통째로 풀기 때문에 해제 결과를 512 MiB(`MaxDecompressedBytes`)로 제한한다. 넘으면 `TranscriptDecompressFailed`로 그 기록만 실패로 남기고 나머지 이관은 계속한다.
- 사라진 폴더를 worktree 상위 폴더로 저장소에 배치하는 규칙은, 그 상위 폴더에 그 저장소의 현재 worktree 외의 다른 폴더가 없거나 상위 폴더가 사라졌을 때만 적용한다. 무관한 폴더와 함께 쓰는 상위 폴더(`/tmp`, 공용 작업 폴더 등)에서 사라진 다른 대화가 그 저장소 프로젝트의 기억으로 섞이지 않게 하기 위해서다. 그런 대화는 기록된 remote·commit 근거로만 배치한다.

## 긴 기억 원문의 청크 임베딩 (2026-10-18)

- 사용자 결정: 긴 노드를 청크별로 임베딩하고 기존 양자화를 유지한다. CPU quint8 / GPU fp32와 turbovec 4-bit 설정은 바꾸지 않는다. 네이티브 검색의 청크 매핑에 필요한 최소 Rust 수정은 사용자가 별도로 허용했다.
- 사용자·모델 발언과 topic의 원문 전체를 tokenizer 기준 최대 512토큰(특수 토큰 포함), 최대 128토큰 겹침(특수 토큰 제외)으로 나눈다. 도구 호출·결과는 계속 임베딩하지 않는다. 질문·직접 임베딩의 2,048토큰 제한과 문서 청크 크기는 구분한다.
- tokenizer가 원문 offset을 제공하지 않아 원문 부분 문자열의 실제 토큰 수를 센다. 한 번의 토큰화 입력은 최대 4,096 UTF-16 단위로 제한하고, surrogate pair를 자르지 않는다. 이는 청크를 덜 채울 수는 있지만 원문을 버리지는 않는다. 원문 노드·정정 그래프는 그대로 두고 `node_vector_chunks`에 각 청크의 원문 UTF-16 범위를 저장한다.
- 벡터를 평균내지 않는다. 검색은 프로젝트 범위를 먼저 적용하고 원문별 최고 점수 청크를 남긴다. 한 원문의 청크가 후보를 독점하면 native 시간·후보 예산 안에서 선택한 원문의 청크를 다음 검색에서 제외하여 서로 다른 원문을 채운다. 각 native 검색은 기존 k ≤ 48 측정 범위를 지킨다. 기존 50,000 후보 제한은 이제 청크 벡터 수에도 적용되므로 긴 문서가 많으면 더 일찍 예산에 도달할 수 있다.
- `find_memory`는 원문 ID와 함께 `matchedSpan { start, end, unit: "utf16" }`을 반환하고 해당 위치의 snippet을 보여 준다. `read_evidence`에 `start`를 offset으로 전달하면 원문의 해당 부분부터 읽는다. 자동 정정 판정은 여전히 원문 노드 기준이다.
- 임베더 identity에 청크 정책 버전·크기·겹침을 포함한다. 기존 단일 벡터 캐시는 섞지 않고, 앱 시작 시 Scope에 묶인 backfill로 새 인덱스를 채운다. 기존 DB marker와 구형 캐시는 유지하며 새 원문을 만들거나 사용자 기록을 수정하지 않는다.
- publication 안에서 청크 ID를 예약하고 벡터를 저장한 다음 원문 완료 marker를 커밋한다. 저장 후 marker 커밋 전에 종료되면 재시작 때 미완료 청크만 제거한다. marker 삭제 시에는 청크 벡터 제거 ID를 별도 journal에 남겨 redaction·retirement·session purge 후에도 청크를 정리할 수 있게 한다. 임베딩 중 원문이 바뀌면 기존 재검증으로 그 결과를 버린다.
- 실제 Granite quint8 비교: 반복 문장 합성 원문(15,628 UTF-16 단위)의 마지막 배포 결정을 묻는 질문을 단독 임베딩했을 때, 정답 청크 순위는 1,024토큰에서 원벡터 3위 / 4-bit 검색 2위, 512토큰에서 모두 1위였다. 256·128토큰도 1위였으나 각각 41·83개 청크가 필요해 21개인 512토큰을 채택했다. 2·3-bit로 바꿔도 1,024토큰 사례는 1위가 되지 않아 양자화 강도는 유지한다. quint8은 배치 구성에 따라 벡터가 달라지므로 질문과 문서를 함께 임베딩한 초기 1,024토큰 실험(정답 9위)과 이 순위를 혼동하지 않는다.
- FP32 비교에서는 1,024·512·256·128토큰 모두 정답 청크가 원벡터 기준 1위였다. 따라서 이 사례에는 모델 양자화의 품질 영향도 있다. CPU 모델을 FP32로 강제 전환하지 않고 512토큰으로 조정하며, GPU의 기존 FP32 경로도 유지한다.
- 실제 모델 → 4-bit 인덱스 → `MemorySearch.find` → `read_evidence` 경로의 캐시 모델 테스트를 추가한다. `MEMORY_EMBEDDING_TEST_ROOT`로 별도 모델 캐시를 지정할 수 있다. 이 합성 사례의 1위를 모든 질문에 대한 순위 보장으로 일반화하지 않는다.
- 동시 에이전트 실행 시 모델 worker는 요청 배치 단위 Semaphore(1)로 물리 실행량을 제한한다. 전체 문서 임베딩을 잠그지 않아 backfill 배치 사이에 검색이 들어갈 수 있다. 대기 중 취소는 전송하지 않고, 실행 중 취소는 해당 worker를 종료한 뒤 종료 확인까지 기다린다. 다음 요청은 새 worker에서 실행하며 다른 에이전트의 대기를 실패시키지 않는다.
- native remove/save 동안 다른 에이전트가 만든 제거 journal을 보존한다. 제거할 journal과 live chunk ID를 하나의 동기 DB 경계에서 읽고 실제 제거·저장한 ID만 확인 처리한다.
- chunk 예약 후 native 저장 중 세션 purge·원문 변경이 가능하므로 marker commit에서도 원문을 재검증한다. 사라지거나 변경된 부모는 완료 처리하지 않고 해당 청크를 제거 journal로 회수하여 다른 에이전트의 검색 publication을 실패 상태로 만들지 않는다. 이 경쟁 구간은 Deferred gate로 재현한다.
- 리뷰 반영(2026-10-18): `Database.atomic`은 모든 fiber가 공유하는 depth로 SAVEPOINT를 중첩하므로, 트랜잭션 안에서는 재검증과 쓰기만 동기로 수행하고 Effect를 `yield`하지 않는다. 노드별 처리 결과는 서로소 유니온(`NodeOutcome`)으로 정한 뒤 `switch`로 쓴다. native await 전에 필요한 청크 ID·제거 journal은 한 트랜잭션에서 읽는다. fiber별 트랜잭션 연결을 주는 `effect/sql`의 `SqlClient.withTransaction`으로 옮기는 일은 리포 전체의 동기 SQLite 사용과 `@effect/sql-sqlite-node`의 `effect ^4.0.5` 요구 때문에 별도 작업으로 둔다.
- native owner는 명령을 하나씩 처리하므로 id별 명령을 병렬로 보내도 빨라지지 않는다. `remove`는 `add`처럼 `ids` 배열을 받는 한 owner 단계로 처리하고 제거된 개수를 돌려준다. 검색 중 매핑이 사라진 청크 ID(2^52 이상)는 원문 seq로 해석하지 않고 버린다. 검색 k 확장은 이전 결과에 의존하므로 순차로 둔다.
- turbovec `VectorIndex`에 `close`를 추가하고 native owner가 인덱스를 `ScopedRef`로 소유한다. reset 교체, 호환되지 않는 저장 인덱스 교체, worker 종료 때 GC를 기다리지 않고 바로 해제한다. 닫힌 인덱스 호출은 해제된 메모리에 닿지 않고 오류를 반환한다. native 경계의 실패는 원래 예외를 `NativeOwnerFailed.cause`로 프로세스 안에 보존하고 IPC로는 reason 코드만 보낸다.

## SQL·worker 경계의 Effect 전환 (2026-10-18)

- 사용자 결정: 청크 임베딩 리뷰 PR 위에 `effect/sql`과 `effect/workers`·`effect/rpc` 전환 PR을 하나 더 올린다. 이 PR은 기반과 임베딩 경로만 옮기고 나머지 DB 모듈은 후속 PR에서 옮긴다.
- SqlClient는 앱이 이미 연 단일 `DatabaseSync` 위에 만든다(`sqlClientOver`). 두 번째 연결을 열면 suspend된 SqlClient 트랜잭션과 동기 `BEGIN IMMEDIATE`가 이벤트 루프를 막아 교착할 수 있기 때문이다. `@effect/sql-sqlite-node`는 `effect ^4.0.5`를 요구하므로 쓰지 않는다.
- 문장·트랜잭션은 `makeSqliteAcquirers`의 연결 lease(Semaphore 1)를 잡는다. 다른 fiber의 문장은 열린 트랜잭션이 끝날 때까지 기다린다. 전환 기간의 동기 `Database.atomic`은 lease를 잡지 않으므로, 바깥 SqlClient 트랜잭션이 열려 있으면 섞지 않고 `TransactionInterleaving`으로 거부한다.
- `withTransaction` 본문은 `Scheduler.PreventSchedulerYield`로 실행한다. 스케줄러 선점으로 트랜잭션 도중 다른 fiber의 동기 `atomic`이 끼어드는 일을 줄이기 위해서다. 정확성은 위 거부 규칙이 보장한다.
- 인덱서·벡터 인덱스·검색 청크 범위 조회는 `SqlClient`와 `SqlSchema`로 옮긴다. 여러 id 조회는 1,000개 단위 `IN` 질의로 묶고, 예약·커밋·정리는 `withTransaction` 하나로 처리한다.
- 임베딩 worker와 native owner worker는 `RpcGroup` 서버로 바꾼다. host는 `RpcClient.layerProtocolWorker`(size 1, concurrency 1)로 연결하고, 벡터는 `Transferable` 스키마로 버퍼를 넘긴다. worker 종료는 RpcClient Scope가 맡아 별도 close 명령을 두지 않는다.
- 임베딩 세션은 `ScopedRef<Option<ModelSession>>`와 Semaphore(1)로 소유한다. 실행 중 취소·load 실패·transport 유실은 세션을 버리고, 다음 요청이 새 worker를 연다.
- native owner host는 요청마다 job fiber를 `FiberMap`에 두고 Semaphore(1) 슬롯과 `Ref` 원장(queued/active)으로 용량 32·중복·취소·조회를 관리한다. 대기 중 떠난 호출자는 전송 전에 제거하고, 실행 중 job은 worker 응답까지 슬롯을 유지한다. worker 종료와 치명적 reason은 남은 대기자를 모두 실패시킨다.

## 남은 DB 접근의 SqlClient 전환과 node:* 정리 (2026-10-18)

- 사용자 결정: 앞 PR을 머지한 뒤 남은 원시 SQLite·`Database.atomic` 사용처를 모두 `SqlClient`로 옮기고, Effect에 대응 API가 있는 `node:*` 모듈을 걷어 낸다.
- `Database`는 열고 마이그레이션한 연결의 `SqlClient`만 제공한다. `Database.sqlite`·`atomic`·`TransactionInterleaving`을 지우고, 동기 SQL이 lease 밖에서 끼어들 일이 없어졌으므로 `withTransaction`의 `PreventSchedulerYield` 우회도 지운다.
- 노드·그래프·해석·검색·secret sweep·가져오기·작업 추적·구독 계정 프로필을 도메인별 커밋으로 옮긴다. 거부 사유는 리터럴 reason을 가진 typed error로 오류 채널에 남긴다.
- SDK가 동기로 묻는 경계(계정 바인딩된 실행의 계정 선택, 카탈로그 키)는 `OAuthProfiles`가 소유한 커밋 스냅샷을 읽는다. 스냅샷은 쓰기와 같은 트랜잭션 안에서 다시 읽어 `Ref`에 둔다. 실행 lease는 `DatabaseSync`를 키로 한 WeakMap 대신 서비스 인스턴스가 소유한다.
- 원시 `DatabaseSync`는 다음 경계에만 남긴다: 시작 시 열기·마이그레이션, 별도 읽기 연결을 쓰는 native 검색 worker, RRSI의 읽기 전용 원본 DB(acquireRelease로 수명 관리), 마이그레이션 경계 테스트, 패키지 smoke 검사와 순수 SQLite 벤치마크 도구.
- 테스트 fixture SQL은 `tests/support/sql.ts`(`sqlAll`·`sqlGet`·`sqlRun`·`sqlExec`·`sqlTransaction`)로 SqlClient를 거친다. `TestEnv`는 `OpenSqlClient` reference로 현재 열린 agent의 연결을 가리켜 `reopen` 뒤에도 닫힌 연결에 쓰지 않는다. `env.use` 안에서는 그 agent 자신의 SqlClient를 쓴다.
- 앱이 쓰지 않는 Effect cluster 엔진이 lease 없는 어댑터로 owner 연결을 공유하던 계약 테스트와 atomic 전용 테스트는 지운다. 재시작 뒤 재생은 owner 엔진 테스트가, 0.0.13 cluster 테이블 제거는 남은 릴리즈 스키마 테스트가 맡는다.
- `node:*`는 Effect 대응 API가 있으면 쓰지 않는다(fs·path·crypto·child_process·http·url). 파일 URL 변환은 `Path.fromFileUrl`·`toFileUrl`로 옮긴다. 대응 API가 없는 `worker_threads`·`os`·`sqlite`·`sea`·`module`·`zlib`·`perf_hooks`·`util`(`parseArgs`·`isDeepStrictEqual`)은 경계에 남긴다.

## OpenAI 호환 엔드포인트의 계정화 (2026-10-18)

- OpenAI 호환 연결을 설정 하나가 아니라 계정 목록으로 관리한다. `ProviderId`의 `openai-compatible`은 연결 종류로 유지하고, 그 아래에 엔드포인트 계정을 여러 개 두며 선택 계정 하나가 새 실행에 쓰인다. 구독 공급자의 계정 목록·선택 계정과 같은 구조다. 엔드포인트마다 `ProviderId`를 만들지 않는 이유는 `ModelSelection`·DB·feature flag·공급자 간 동의가 고정된 `ProviderId`를 키로 쓰기 때문이다.
- 계정은 이름·Base URL·키체인 항목(`credentialEntry`)만 가진다. 컨텍스트 창·출력 한도·도구 호출·추론 강도 공개 정보는 모델의 속성이므로 계정 아래 등록 모델 카탈로그(`models`)에 둔다. 구독 계정이 공급자 카탈로그를 갖는 것과 같은 모양이며, 서버가 한도를 알려 주지 않으므로 모델은 사용자가 등록한다. `/models` 조회는 등록을 돕는 후보 목록과 등록 모델의 추론 강도 갱신에만 쓴다.
- 키는 계정마다 별도 키체인 항목에 서버 URL과 함께 저장한다. 키가 있는 계정의 주소를 바꾸려면 새 키 또는 명시적 삭제가 필요하고, 주소가 바뀌면 이전 서버가 공개한 추론 정보를 지운다. 계정 삭제는 키를 먼저 지운 뒤 설정을 쓴다.
- 모델 선택은 기존 전역 `provider`·`model`을 유지한다. 계정을 바꾸면 같은 모델 ID가 새 계정에 있으면 유지하고, 없으면 새 계정의 첫 모델로 바꾼다. 선택 모델을 카탈로그에서 지우면 남은 첫 모델로 옮긴다. 실행 중인 run은 시작한 계정 ID에 고정되어 도중의 계정 전환이 키를 바꾸지 않는다.
- 0.0.15까지의 `openaiCompatible` 단일 설정은 읽을 때 `default` 계정과 모델 하나로 해석하고 기존 키체인 항목(`openai-compatible-api-key`)을 그대로 쓴다. 다음 계정 쓰기에서 `compatibleAccounts`로 대체하며 키를 옮기는 별도 작업은 하지 않는다.
- `/api/accounts`가 모든 공급자의 계정 목록과 작업을 맡는다. 응답 view는 연결 종류 태그(`subscription` / `compatible-endpoint`)를 가진 유니온이고, 선택·삭제·이름 변경 intent는 공통이며 로그인(`add`·`cancel`)과 엔드포인트 연결·모델 등록·테스트·후보 조회는 연결 종류별 intent다. 기존 `/api/settings/compatible`과 설정 화면의 호환 공급자 페이지는 제거하고 계정 관리 화면에서 엔드포인트와 모델을 관리한다.

## 남은 node:* 모듈의 Effect 전환 (2026-10-18)

- 사용자 결정: 별도 패키지가 아닌 벤치마크·측정 스크립트(`tools/native-search-*`, `io-range-benchmark`, `suspense-verification`)는 지운다. 나머지 `node:*`는 Effect 추상화가 있으면 그것으로 옮긴다. 앞 절의 "대응 API가 없어 남긴다" 목록 중 `worker_threads`·`util`·`perf_hooks`·`net`·`assert`는 대응이 있어 이 결정으로 대체한다.
- 모든 worker(가져오기·redaction·샌드박스·Kiwi)는 `RpcGroup` 서버와 `NodeWorker`/`NodeWorkerRunner` RPC로 통신한다. `parentPort`·`postMessage`·요청 ID와 대기자 Map은 두지 않는다. 남는 `node:worker_threads`는 `NodeWorker.layer` 안의 `Worker` 생성자와 시작 설정 `workerData`뿐이다(`NodeWorkerRunner`에 시작 설정을 받는 API가 없다).
  - worker 종료는 Scope가 맡는다. Scope가 닫히면 `NodeWorker`가 종료를 요청하고 5초 안에 끝나지 않으면 강제로 끈다. 예전에는 바로 `terminate()`했다.
  - worker 실패는 리터럴 reason(가져오기 `start`/`count`/`pass`/`lost`, redaction `redaction-failed`/`worker-lost`)만 전달한다. 원래 오류 문장은 worker 로그에만 남고, 설정 화면은 코드에 맞는 문구를 보인다.
  - 샌드박스 worker는 `Prepare`/`Finish` 두 RPC다. `SandboxManager.reset`은 worker Scope의 finalizer로 옮겨 정상 종료와 중단 모두에서 정리된다.
  - Kiwi 세션은 임베딩처럼 `ScopedRef`가 소유하고, 모델 빌드에 실패한 worker는 다음 요청에서 새로 띄운다.
- Goal 워커의 역방향 owner RPC는 Effect worker 프로토콜에 MessagePort 플랫폼 어댑터(`effect-rpc-message-port.ts`)를 끼워 쓴다. 원장·권한 검사(`makeOwnerRpcEffect`)는 그대로다. 포트가 닫힌 뒤 들어온 요청은 바로 실패하지 않고 프로토콜 재연결 주기(1초) 안에 실패한다. 서버 layer는 포트 Scope가 소유한 fiber에서 빌드한다.
- worker 파일은 `@effect/platform-node` 진입점 대신 쓰는 하위 모듈만 불러온다. 진입점은 `NodeRedis`까지 평가해 시작이 느려지고, `redis`가 없는 실행 파일의 runtime 폴더에서는 Kiwi·임베딩 worker가 시작하지 못했다.
- 실행 파일은 모든 worker를 한 파일(`.mjs`)로 묶는다. Kiwi·임베딩 worker는 자기 모듈만 묶고 모델 패키지는 runtime 폴더의 `node_modules`에서 쓴다. 원본 `.ts`를 복사하던 때는 옆 모듈의 상대 import가 실행 파일 안에서 풀리지 않았다.
- `ScopedRef.set`은 새 값을 interruption 없이 얻으므로, worker 세션(임베딩·Kiwi·가져오기)은 획득만 `Effect.interruptible`로 연다. 그러지 않으면 모델 로드 중에 받은 SIGTERM이 로드가 끝날 때까지 서버 종료를 막는다. 앞 PR부터 있던 문제로, 실행 파일에서는 임베딩 worker가 시작하지 못해 가려져 있었다.
- CLI 인자는 `effect/cli`로 파싱한다. 내장 전역 플래그는 끄고(`CliConfig.builtIns: []`) 기존 옵션 이름·사용법 문구를 유지한다. `isDeepStrictEqual`은 `Equal.equals`로, 포트 점유 확인은 `NodeSocketServer`의 scoped bind로, 측정 시간은 `Clock`·`Effect.timed`로, 테스트 단언은 vitest `expect`로 바꾼다.
- 홈 폴더·임시 폴더·전체 메모리는 Effect에 대응 서비스가 없어 `runtime/host-system.ts`만 `node:os`를 쓰고 나머지는 그 Effect 값을 읽는다.
- 남기는 `node:*`와 이유: `sqlite`(Effect의 SQLite 드라이버는 별도 네이티브 패키지라 SEA 제약과 맞지 않아 자체 `SqlClient`가 `node:sqlite`를 감싼다), `sea`(실행 파일 자산), `module`(`createRequire`: SEA 본문은 네이티브 패키지를 require로만 부른다), `zlib`(설치본에는 HTTP 응답 압축만 있고 zstd 해제가 없다), 테스트의 `async_hooks`·모듈 로더 hook의 `url`(Effect 런타임 밖에서 동기로 돈다).

## 개발용 관측과 프로파일링 도구 (2026-10-18)

- 사용자 결정: 기본 관측 경로는 OTLP, Effect devtools는 개발용 보조 경로로 둔다. clinic.js처럼 사람이 보는 HTML 대신 에이전트도 읽을 수 있는 텍스트 요약을 만든다.
- `@effect/opentelemetry`는 쓰지 않는다. 설치본 `effect/observability`의 `OtlpTracer`·`OtlpMetrics`를 `layerFromConfig`로 쓰고, 기존 OpenTelemetry SDK가 없으므로 Effect 문서가 권하는 내장 경로를 택한다.
- 에이전트 런타임(`apps/agent/app/.server/agent.ts`) 최하단에 관측 Layer를 둔다. 표준 `OTEL_*` 변수가 없으면 아무것도 내보내지 않는다. 로그는 프롬프트와 공급자 응답을 담을 수 있어 OTLP로 내보내지 않는다. `CONTEXT_AGENT_DEVTOOLS_URL`이 있으면 devtools tracer가 OTLP tracer를 감싼다.
- `tools/profile/main.ts`가 OTLP·devtools 수집기와 요약기를 맡는다. 두 수집기는 같은 span NDJSON을 쓰고, span 속성은 숫자·불리언만 남긴다. CPU는 Node의 `--cpu-prof` 결과(`.cpuprofile`)를 같은 요약기로 읽는다.
- worker 내부 span은 이번 범위에서 내보내지 않는다. worker CPU는 `--cpu-prof`가 thread별 파일로 남긴다.
- 사용자 결정: 메모리 도구는 고친다. `MemoryTools.forRun`은 Effect가 되어 호출한 실행의 context를 잡고, 도구 Effect는 그 위에 서비스를 덮어 돈다(`MemoryToolEnvironment.caller`). 그래서 도구 span이 run span과 같은 trace에 붙는다. `forProject`는 Layer를 만들 때의 context를 쓴다. BTW도 질문을 처리하는 `BtwChat.handle`의 context를 넘긴다. Goal native owner 경로도 같은 실행 안에서 따로 빌드한 `createMemoryTools`를 부를 뿐이고, 아티팩트가 `effect`를 번들하지 않아 호스트 런타임을 공유하므로 실행 context를 넘긴다.
- 사용자 요청: delegate(`DelegateTools.forRun`)·workflow(`WorkflowTools.forSession`) 도구도 실행 context를 `caller`로 받아 run trace에 붙인다. 서비스는 Layer를 만들 때의 것을 위에 덮어 그대로 쓰고, tracer와 부모 span만 실행에서 온다.
- 사용자 결정 (2026-10-19): 실행 context는 인자로 넘기지 않고 요구 타입으로 주입한다. run 도구 팩토리(파일·outside·approved·MCP·스킬·Kagi·delegate·workflow·백그라운드·그림 미리보기·메모리 `forRun`)는 `Effect<도구, E, Tracer.ParentSpan>`을 돌려주고, 안에서 `runTrace`(`Context.Context<Tracer.ParentSpan>`)를 읽는다. span 밖에서 도구를 만들면 컴파일되지 않는다. `Effect.fn`으로 감싼 팩토리는 자기 span이 시작되기 전에 읽어, 도구가 팩토리 span이 아니라 run span 아래에 붙게 한다.
- 이 타입으로 `AgentChat.handle`에 span이 없어 채팅 도구가 붙을 run span이 없었던 것을 찾았다. `AgentChat.handle`·`CardAgent.run`·`CardAgent.verify`에 span을 달았다. `Effect.fn`의 타입은 `ParentSpan` 요구를 지우지 않으므로 `BtwChat.handle`은 `fnUntraced`에 `Effect.withSpan`을 붙인다.
- 절차는 `.agents/skills/effect-profile` 스킬에 둔다.

## 저장소 전체 Effect 오류의 typed error 정리 (2026-10-18)

- 사용자 요청: Effect 로직 전체에서 실패가 typed error로 드러나게 한다. 칸반 정리와 같은 기준을 칸반 밖 코드(`packages/memory-agent/src` 전체, `apps/agent/app`)에 적용했다.
- 예상 실패는 `Data.TaggedError` 대신 `Schema.TaggedError`와 리터럴 reason으로 정의한다. `orDie`·`Effect.die`는 실제로 도달할 수 없는 불변식과, 오류 채널이 `never`인 상위 인터페이스(`effect/workflow`의 `WorkflowEngine`) 경계에만 남긴다.
- 실패를 기록하고 끝내는 공용 헬퍼는 `runtime/logged-failures.ts` 한 모듈에 둔다(`stopLogged`·`fallbackLogged`·`logFailure`·`ignoreLogged`·`failureTags`). 로그에는 오류 태그와 reason 태그만 남기고, 원문 메시지·경로·명령 출력·공급자 본문은 남기지 않는다. 결함은 `Defect`로 표시하고, interruption은 그대로 통과시킨다.
- 정리 작업의 실패가 원래 실패를 덮어쓰지 않게 한다. finalizer 안의 best-effort 정리(worker 종료, 임시 파일·snapshot 삭제, SDK iterator close, MCP shutdown)는 실패해도 결함으로 만들지 않고 태그만 로그한다.
- 결함과 interruption을 typed 실패로 바꾸던 `catchCause`는 `catchTag`·`catchReason`으로 좁힌다. 결함은 결함으로 전파한다. 예외로 `catchCause`를 남기는 곳은 다음과 같다. 사용자가 대기·승인을 중단한 제품 취소 기록, 권한 분류의 fail-closed 처리, 경로·비밀이 모델로 새지 않게 막는 SDK 도구 경계의 redaction, 담당 모듈이 원문 없이 결함을 고정 코드로 정규화하는 경계(worker 실패의 `RUN_ERROR`, owner RPC ledger의 `uncertain` 정산).
- route는 오류 태그·reason을 HTTP 상태와 안전한 코드로 바꾸는 표(`.server/kanban-failures.ts`, `.server/account-failures.ts`)를 거친다. 표에 없는 오류가 오류 채널에 있으면 컴파일되지 않는다. route에서 난 결함은 `answerDefect`로 500 `internal_error`를 응답하고 원문은 싣지 않는다.
- 브라우저는 `refusalOf`로 `ApiError`만 골라 코드별 문구를 보이고, 그 밖의 실패에는 고정 문구를 보인다. 저장된 가져오기 실패·GPU 확인·RRSI·sandbox 설정 실패 사유는 알려진 코드에만 문구를 붙이고, 모르는 값(옛 원문 포함)은 일반 문구로 보인다.
- 사용자 결정을 기다리는 동작은 이번 정리에서 바꾸지 않았다. 결함 뒤에도 계속 도는 루프(가져오기 감시, transcript pass, lease 갱신, 승인 중계), 외부 에이전트·MCP·ACP·채팅 스트림의 원문 오류 표시, 모델이 받는 읽기 도구 오류 원문, 채팅 스트림 종료 시 큐 정리 실패의 `orDie`가 여기에 해당한다.

## 원문 오류 표시와 백그라운드 루프 실패 정책 (2026-10-18)

- 사용자 결정: 외부 에이전트·MCP·ACP·채팅·BTW 스트림의 오류는 `{ code, detail }`로 다룬다. 화면에는 코드 문구를 보이고, 원문은 기본으로 접힌 "자세히"에서 보인다. `detail`은 `SecretRedactor.shownDetail`을 거친다(1000자로 자르고, 가리기에 실패하면 `null`). 코드 문구 표는 `externalAgentFailureText`·`runFailureText`에 둔다. 모르는 코드와 옛 기록은 `run_failed` 일반 문구로 보인다. ACP editor 오류는 message에 코드 문구를, data에 `{ code, detail }`을 담는다.
- 사용자 결정: 모델이 받는 도구 실패는 `{ error, cause, detail }`이다(`detail`은 redaction된 원문). 모델이 경로 등을 고쳐 재시도할 수 있게 원문을 유지한다. `@tanstack/ai@0.61.0`은 도구 throw를 `{ error: message }`로 고정하므로, catch에서 심볼 속성의 구조화 결과를 쓰게 하는 pnpm patch(`patches/@tanstack__ai@0.61.0.patch`)를 둔다. `@tanstack/ai`를 올리면 이 패치를 다시 만든다. `delegate_to_agent` 결과의 `error`/`reason` 문자열은 `failure: { code, detail }`로 바뀐다.
- 사용자 결정: 백그라운드 루프는 실패 종류로 나눈다. 예상 실패(공급자·git·네트워크·DB 등)는 10초부터 지수 backoff로 최대 5회 재시도하고 간격 상한은 5분이다. 소진하면 그 루프만 멈춘다. 결함은 재시도 없이 멈춘다. 상태는 `LoopHealth`(Healthy·Retrying n/5·Exhausted·Defected)로 서버 메모리가 소유하고, 화면에 다시 시작 버튼을 둔다. 앱을 재기동하면 정상 상태로 시작한다.
  - 칸반: 카드 통합·merge 단계가 소진되거나 결함이 나면 그 보드 루프 전체가 멈춘다. 다시 시작하면 다음 look이 그 단계를 다시 실행한다. 카드 단위 실패 사다리(retry_backoff → blocked → dead-letter)는 그대로다.
  - 가져오기: 감시 상태는 `overview.watch`, 다시 시작은 `restart_watch`다. transcript pass는 typed 실패만 항목 실패로 기록하고, 결함이 나면 pass를 멈춘다.
  - ACP lease 갱신·승인 중계는 소진·결함 시 그 루프만 멈추고 태그만 로그한다(별도 프로세스라 Discord 보고는 하지 않는다). 갱신이 멈추면 90초 뒤 lease가 만료되어 앱이 읽기 전용이 되고, 중계가 멈추면 승인은 앱 화면에서 답한다. 브라우저 lease 갱신도 같은 schedule로 재시도하고, 소진하면 기존 관찰·claim 경로로 돌아간다.
- 사용자 결정: 결함은 Discord webhook으로 보고한다(Sentry 대용). `DISCORD_WEBHOOK_URL`을 재사용하고, GlobalConfig `defectReports`(기본 켜짐, webhook이 없으면 무시)와 `/report` 체크박스로 끈다. 메시지는 `[결함] 태그 @ 위치(span) ×n`에 버전·플랫폼·sessionId/goalInstanceId의 SHA-256 앞 12자·redaction된 요약 300자·스택 5줄을 붙인다. fingerprint(태그@위치)당 10분에 1회, 전체 분당 5회로 제한하고, dropping Queue(64)와 동시 2개로 보낸다. 전송 실패는 `defect_report_failed` 태그만 로그한다. 결함 기록은 `logDefect` 한 경로로 모은다(루프·`answerDefect`·finalizer).
- 채팅 응답 스트림이 끝날 때의 큐 정리(`settleQueue`)가 실패하면 그 세션의 대기 메시지를 모두 보류(`holdWaiting(stopped)`)해 사용자 확인 없이 다음 턴으로 보내지 않는다. 보류도 실패하면 결함으로 보고한다. 스트림은 정상 종료한다.

## 제보의 자동 증거 묶음과 진단 초안 (2026-10-19)

- 사용자 결정: 제보를 받는 개발자는 사용자의 로컬 DB·세션에 접근할 수 없으므로, 제보 하나로 원인을 찾을 수 있게 근거를 자동으로 묶어 보낸다. 증거를 하나씩 고르던 선택 UI와 항목별 편집, 항목 상세 조회(8,000자) 엔드포인트는 없앤다. 사용자는 진단·초안(편집 가능)과 보낼 묶음 전체(읽기 전용, 접힌 섹션)를 확인하고, 직접 눌러야만 보낸다.
- 묶음은 환경(버전·플랫폼·공급자/모델 종류·칸반·MCP·외부 에이전트 상태), 연동·루프 상태, 최근 결함, 세션 타임라인(run·대화 발췌·도구 호출·승인·Work Trace·칸반 카드의 failure_streak·replans·reason)이다. 상한은 run 30개, run당 이벤트 60개, 원문 1,500자(실패 결과·run 오류는 6,000자), 결함 20개, run 없는 항목 20개다. 잘림은 묶음에 표시한다. 모든 원문은 SecretRedactor를 거친다.
- 로컬 ID는 SHA-256 앞 12자로만 남기고, 관계는 순번(`run-N`, `run-N/call-M`)으로 표현한다.
- 진단은 페이지를 열 때 자동으로 돌리지 않고 버튼 한 번으로 실행한다(모델 비용, 사용자가 증상을 쓴 뒤 실행). 진단 입력은 서버가 묶음에서 만든다. 환경 3,000자, 타임라인 개요 8,000자(최신 우선), 실패 run 최대 10개×3,000자이며, 응답에 `summary`를 더한다.
- 전송은 Discord webhook 메시지 본문에 초안을, 첨부 `context-agent-evidence.json`에 묶음을 담는다(상한 4,000,000바이트, 비부스트 서버 10MiB 이내). 중복 판정 해시는 초안과 묶음을 함께 본다. 복사·파일 저장도 같은 묶음을 쓴다. `DefectReporter.recent`는 webhook이 없어도 최근 결함을 기억해 묶음에 넣는다.
- 설정 화면의 MCP 서버·외부 에이전트 명령줄과 URL은 서버에서 `shownDetail`로 가려 응답한다(`target: string | null`). 설정 파일 자체는 바꾸지 않는다.

## compatible 메인 채팅 tool 노출과 모델 턴 진단 로그 (2026-10-20)

- 메인 채팅과 btw가 compatible 모델에 tool을 줄지는 선택된 endpoint 계정에 등록된 그 모델의 `toolCalling`으로만 정한다(`compatibleToolCalling`). 계정 도입 전 단일 `openaiCompatible` 설정은 `compatibleAccountsOf`가 읽어 같은 판단에 들어간다. 메인 채팅이 레거시 `openaiCompatible.toolCalling`만 읽어, 계정으로 저장된 설정(레거시 키를 지움)에서는 tool이 항상 빠지고 모델이 "확인하겠습니다"만 내고 멈췄다.
- compatible 어댑터는 provider 턴이 끝날 때(`RUN_FINISHED`) `Compatible model turn finished` 로그에 SDK run ID, `finishReason`, 보낸 tool 정의 수, 받은 tool call 수만 남긴다. 프롬프트·응답 본문·모델 ID·endpoint·키는 남기지 않는다. 진단용 임시 로그가 아니라 유지한다.

## Docker로 Linux 실행 파일 빌드와 실행 (2026-10-20)

- 저장소 루트의 `Dockerfile`은 `pnpm build`(`vp run package`)가 만드는 실행 파일을 Linux에서 빌드하고, 그 실행 파일을 컨테이너에서 실행한다. 빌드 컨텍스트가 저장소 루트이므로 `docker build .`만으로 쓸 수 있게 루트에 둔다.
  - `pnpm build:docker`: linux/amd64와 linux/arm64 실행 파일을 함께 만들어 `apps/agent/dist/docker/context-agent-linux-<arch>/`에 둔다.
  - `pnpm start:docker`: 이 머신용 이미지를 만들고 `http://localhost:5173`으로 실행한다. 저장 루트는 `context-agent-data` 볼륨(`/data`), 비밀값은 `context-agent-secrets` 볼륨(`/secrets`), 프로젝트 폴더는 `/workspace`다.
- 아키텍처에 묶이지 않게 플랫폼마다 따로 빌드한다(다른 아키텍처는 에뮬레이션). 실행 파일에는 대상 플랫폼의 Node와 네이티브 addon(turbovec, onnxruntime 등)이 들어가므로 `$BUILDPLATFORM`에서 교차 컴파일하지 않는다. Docker로는 Linux만 만든다. macOS와 Windows는 각 머신에서 `pnpm build`로 만든다.
- 빌드 단계는 Vite+ Docker 가이드를 따라 `ghcr.io/voidzero-dev/vite-plus`(로컬 vite-plus와 같은 버전)를 쓰고, turbovec용 Rust 1.99.0만 더한다. Node는 `vp`가 `.node-version`에서 받는다. 설치는 `--ignore-scripts`로 한다. prepare 스크립트는 git hook과 lint 도구만 바꾸고 빌드에는 쓰이지 않는다.
- 실행 단계는 Vite+ 가이드가 권장하는 glibc 기반 `debian:bookworm-slim`에 `libatomic1`을 더한다. Alpine(`gcompat`)은 실행 파일이 `fcntl64`, `__res_init` 심볼을 찾지 못해 시작하지 못했고, `onnxruntime-node`에 musl 바이너리가 없어 musl 빌드도 할 수 없다. distroless(`cc-debian12`)는 `libatomic.so.1`이 없다. amd64와 arm64 컨테이너 모두 HTTP 200과 루프백이 아닌 Host의 403을 확인했다.
- 빌드 단계의 Rust는 이미지의 비루트 `vp` 사용자 소유로 복사한다. cargo가 `/usr/local/cargo`에 git과 레지스트리 캐시를 쓴다.
- 서버의 루프백 전용 정책(위 "배포: 실행 파일")은 바꾸지 않는다. 컨테이너 안에서 `socat`이 `0.0.0.0:8080`을 `127.0.0.1:5173`으로 넘기고, 호스트에는 `-p 127.0.0.1:5173:8080`처럼 루프백에만 publish한다. 브라우저의 Host는 `localhost`라 기존 Host 검사를 통과하고, 루프백이 아닌 Host는 컨테이너에서도 403이다.
- `--broadcast` 플래그를 둔다. 서버를 `0.0.0.0`에 열고 Host 검사를 하지 않는다. 네트워크에서 이미 닿는 서버라 DNS rebinding 방어의 의미가 없기 때문이다. 교차 사이트 검사(`rejectCrossSite`)는 그대로다. 인증이 없으므로 실행 시 stderr로 경고하고, 기본값은 루프백 그대로다. 컨테이너에서는 `docker run -p 5173:5173 … --broadcast`로 앱 포트를 직접 publish한다.
- 비밀값(API 키, OAuth 토큰, Kagi 키)의 저장소는 `CONTEXT_AGENT_SECRET_DIRECTORY`로 고른다. 없으면 지금처럼 OS 키체인이고, 있으면 그 폴더에 entry마다 AES-256-GCM으로 암호화한 파일 하나를 둔다(`memory-agent/src/runtime/keyring.ts`). 컨테이너에는 OS 키체인(Secret Service)이 없어 키체인 저장이 `keychain_failed`로 실패했고, 컨테이너 안 `gnome-keyring`과 D-Bus도 기본 keyring을 만들지 못했다.
  - 파일 저장소는 명시적으로만 켠다. 키체인이 실패했다고 파일로 바꾸지 않고, 파일 저장소가 실패해도 키체인으로 바꾸지 않는다(R14). Docker 이미지는 `CONTEXT_AGENT_SECRET_DIRECTORY=/secrets`로 켜고, 저장 루트와 따로 백업·삭제할 수 있게 별도 볼륨으로 둔다.
  - 암호화 키는 볼륨 밖에서 받는다. `CONTEXT_AGENT_SECRET_KEY`(Base64 32바이트, `openssl rand -base64 32`) 또는 Docker secret 파일 경로인 `CONTEXT_AGENT_SECRET_KEY_FILE`이다. 키가 없으면 저장과 읽기가 `SecretFileStoreFailed`(`key_missing`)로 실패한다. 키를 잃으면 저장된 값을 읽을 수 없다.
  - 파일 이름은 `sha256(service + "\n" + account)`이고, 같은 문자열을 AAD로 써서 다른 entry로 복사한 파일은 복호화되지 않는다. 쓰기는 임시 파일과 rename으로 하며 권한은 폴더 0700, 파일 0600이다.
  - 세 키체인 사용처(`SecretStore`, OpenAI 호환 계정 키, OAuth 자격증명)는 모두 `openKeyringEntry`로 entry를 연다. 컨테이너에서 Kagi 키 저장, 재시작 후 유지, 키 없는 실행의 실패를 확인했다.
- 저장 루트 잠금(`backend.lock`)에 소유 프로세스의 시작 시각(`performance.timeOrigin`)을 함께 남긴다. 기록의 pid가 현재 프로세스와 같아도 시작 시각이 다르면 이전 실행이 남긴 것으로 보고 지운다. 강제 종료된 컨테이너를 같은 볼륨으로 다시 띄우면 진입점이 매번 같은 pid를 받아, 살아 있는 소유자로 오인하고 시작하지 못했다. 같은 프로세스 안의 두 번째 잠금은 여전히 거부한다.
- 이전 `apps/agent/Dockerfile`은 React Router 템플릿(npm, `package-lock.json`)의 잔재라 현재 저장소에서 빌드되지 않았다. 이 파일을 지우고 루트 `Dockerfile`과 `.dockerignore`로 대체한다. `tools/rrsi/Dockerfile`은 자기 `Dockerfile.dockerignore`를 그대로 쓴다.

## 호환 모델의 출력 한도 없음 (2026-10-20)

- 호환 모델의 `outputBudget`은 `null`(제한 없음)을 받는다. `null`이면 요청에 `max_tokens`를 넣지 않아 서버 자체 한도가 적용되고, 입력 창은 `contextWindow` 전체다. 새 모델을 등록할 때 기본값도 제한 없음이며, 설정에서 스위치로 켜면 4096부터 입력한다. 이미 저장된 숫자 값은 그대로 읽는다.
- 이유: 출력 한도는 서버 정책에서 받아 오지 않고 사람이 넣는 값이며 기본 4096이었다. 추론 모델은 추론 토큰도 `max_tokens`에 포함되므로, GLM-5.3-Flash(vLLM, 약 225 tok/s)가 4096 한도에서 약 20초 추론하다 답 없이 끝났고 run은 `completed`로 보였다. 이 vLLM 서버는 `max_model_len`(1,048,576)만 알리고 출력만의 한도는 없다.
- 같은 서버에서 `reasoning_effort`(`none`/`low`/`high`)와 `chat_template_kwargs.enable_thinking=false`는 추론 토큰 수를 일관되게 줄이지 못했다. 추론 제어가 먹는지는 모델의 chat template에 달려 있어, 이 서버에서 추론 길이를 막는 수단은 출력 한도뿐이다.

## 예산 있는 네이티브 검색의 응답 대기 시간 (2026-10-20)

- 호스트는 `memory-search`와 `vector-search-controlled` 응답을 고정 2초가 아니라 요청 예산(`remainingMs`, `budgetMs`)에 2초를 더한 만큼 기다린다(`native-search/client.ts`의 `replyDeadline`). 나머지 명령은 2초 그대로다.
- 이유: 50k 크기 상한을 뺀 뒤(위 2026-10-20 항목), 남은 예산이 직전 호출 시간 이상이면 다음 엔진 호출을 허용한다. 이미 허용된 호출은 중단할 수 없어 예산 끝 근처까지 간다. 호스트 타이머도 2초라 네이티브가 `budget-exceeded`를 돌려주기 전에 `request-timeout`이 먼저 났고, find_memory가 `NativeMemorySearchFailed` 대신 `VectorIndexError(search)`로 실패했다.
- 호스트 타이머는 멈춘 worker를 끊는 용도로만 남는다. 예산 소진은 네이티브가 typed 결과로 알린다.

## dev 실행의 span 수집 기본 활성화 (2026-10-20)

- `vp run dev`(`all`, `agent`)는 기본으로 `tools/profile`의 OTLP 수집기를 `127.0.0.1:4318`에 띄우고, 백엔드에 `OTEL_TRACES_EXPORTER=otlp`와 그 endpoint를 넘긴다. span은 `apps/agent/build/dev-spans-<backend-port>.ndjson`에 쌓이고 `node tools/profile/main.ts summarize`로 읽는다.
- `--otlp-port`로 포트를 바꾸고 `--no-otel`로 끈다. 끄면 백엔드는 호출한 쪽의 `OTEL_*`를 그대로 받는다. 별도 환경변수는 두지 않는다.
- 이유: 실행 중인 서버에서 find_memory 실패의 단계별 시간과 오류 여부를 재시작 없이 다시 볼 수 없었다. 로컬 수집기는 문자열 속성을 버리므로 프롬프트나 오류 본문은 파일에 남지 않는다. 수집기는 백엔드보다 나중에 끝내 마지막 span까지 받는다.
- 수정(2026-10-20): 수집기는 `127.0.0.1`에만 연다. 처음에는 모든 인터페이스(`*:4318`)에 열려 같은 네트워크에서 span을 넣을 수 있었고, `127.0.0.1`만 보는 시작 전 포트 검사도 충돌을 잡지 못했다. dev는 수집기의 stdin을 파이프로 잡고, 수집기는 `--until-stdin-closes`로 stdin이 닫히면 끝난다. Effect `ChildProcess`가 macOS에서 자식을 별도 프로세스 그룹(`detached`)으로 띄워, dev가 자기 종료 처리를 끝내기 전에 죽으면 수집기만 남아 다음 실행이 `EADDRINUSE`로 실패했다.

## RRSI 실제 사용 기반 기억 평가 (2026-10-19)

- 사용자 결정: RRSI는 에이전트 성능 측정이 아니라 사용자 에이전트의 자가 개선에 쓴다. 기억 평가 과제를 합성 대화 대신 실제 사용 기록에서 만든다. 모델 가중치는 바꾸지 않고, 하네스 프로필과 코드 후보만 개선 대상으로 둔다.
- 정답은 사용자가 이전 답을 정정한 기록(`corrects` 엣지, 사용자 노드 → 정정된 노드)이다. 정정 하나가 과제 하나이며, import된 Claude Code·Codex 세션도 포함한다. 답의 형식은 기존 계약(`decision`과 `evidenceIds`)을 쓰되, 채점은 정정한 사용자 노드 하나만 정확히 인용했는지로 한다. 실제 정정에는 정해진 문구가 없어 `decision` 문자열은 비교하지 않는다.
- 질문과 기대 결정은 GLM이 corpus를 만들 때 한 번만 생성하고, corpus 버전으로 고정한다. 기대 결정이 정정 원문에 없는 과제는 버린다.
- evolve/validation/sealed는 세션 단위로 60/20/20 나눈다. 같은 세션의 정정이 서로 다른 세트에 들어가지 않는다.
- 평가는 메인 저장소 스냅샷(DB 복사본·벡터 색인)과 실제 embedding 모델로 한다. 스냅샷과 모델은 평가 컨테이너에 읽기 전용으로 연결하고, 컨테이너 안에서 쓰기용 사본을 만든다. 이미지에 데이터를 넣지 않고 네트워크 차단은 유지한다. 과제마다 새 세션에서 질문한다.
- coding 과제는 실제 기록에 판정할 정답이 없으므로 기존 합성 과제를 회귀 방지용으로만 남긴다.
- corpus와 스냅샷은 `.rrsi-local/`에만 두고 커밋하지 않는다. 모델 요청은 메인 채팅이 쓰는 공급자로만 보낸다.

## 동작 개선 실험을 열린 프로젝트 개선으로 전환 (2026-10-20)

- 사용자 결정: 동작 개선 실험의 대상을 에이전트 설정이 아니라 열린 프로젝트 자체로 바꾼다. 대상은 보관되지 않은 프로젝트다.
- 모든 개선 후보는 코드 변경과 지침 변경을 함께 담는다. 지침은 그 프로젝트의 에이전트 지침 파일(`AGENTS.md`·`CLAUDE.md` 등)이다. 같은 실수를 반복하지 않게 하는 내용이 코드 수정과 한 후보로 묶인다.
- 앱은 개선을 직접 실행하지 않고 저장소마다 개선 항목을 마크다운 문서로 기록한다. 항목마다 근거와 함께 Target·Change(코드와 지침)·Constraints·Ownership·Acceptance를 갖춘 작업 명세를 담아, 사용자가 원하는 도구(에이전트, Orca 같은 orchestration 등)에 그대로 넘길 수 있게 한다. 앱이 사용자 저장소를 바꾸거나 merge·push하지 않는다.
- (2026-10-20 변경) 처음에는 Orca orchestration으로 실행하기로 했으나 철회했다. Orca는 개발자의 개발 환경이지 에이전트 사용자의 환경이 아니다.
- 개선 항목 찾기는 백그라운드 작업으로 돈다. 한 번에 하나만 돌고, 화면은 진행 상황(저장소·해석한 항목 수)을 보여 주며 중지할 수 있다. 중지하거나 실패한 스캔은 결과를 남기지 않고 이전 결과를 그대로 둔다. 모델 호출이 오래 걸려도(실제 기록에서 약 4.5분) HTTP 요청을 붙잡지 않기 위해서다.
- 예전 동작 개선 실험(RRSI: 하네스 프로필 후보 생성·Docker 평가·채택, 사용 기록 기억 과제 corpus)은 제거했다. Goal은 더 이상 채택된 하네스 프로필을 읽지 않고, 기억 검색 보충은 기본값(5줄, 600 토큰)으로 고정한다. 데이터베이스의 `rrsi_*` 표는 마이그레이션 기록이라 남기며, 앱은 더 읽거나 쓰지 않는다.
- 고칠 거리는 그 프로젝트의 실제 사용 기록(정정, 실패한 작업·도구 호출, 칸반 반복 실패)에서 찾는다. 기억 embedding은 비슷한 신호를 묶고 관련 근거를 찾는 데 일부 쓴다. 평가 컨테이너에 저장소 전체 스냅샷을 넣지 않는다.

## 변형 분기는 Effect match를 기본으로 (2026-10-20)

- 사용자 결정: 리터럴 태그를 가진 서로소 유니온의 분기는 `switch` 대신 Effect의 `match`로 쓴다. Schema 유니온은 `Schema.toTaggedUnion("<tag>")`로 정의해 `.match`로, 일반 값은 `Match.discriminatorsExhaustive("<tag>")`(`_tag`이면 `Match.valueTags`)로 분기한다. 모든 경우를 처리해야 타입 검사를 통과한다.
- 새 코드에는 `switch`를 쓰지 않는다. 기존 `switch`는 그 코드를 고칠 때 함께 바꾼다. `"key" in obj` 판별 금지는 그대로다.

## 메모리 탐색 랩과 셸 스킬 경계 (2026-10-21)

- 탐색 단계 격리 랩(`packages/memory-agent/eval/memory-research-lab.ts`)은 패키지 스크립트 `eval:memory-lab`이 진입점이다(스테이지 선택 인자는 `--` 뒤). 셸 스킬 `memory-research-lab`은 레포 루트 실행과, 기본 TMPDIR이 쓰기 불가한 샌드박스에서만 `node_modules/.vp-tmp`로 TMPDIR을 폴백하는 래퍼일 뿐 유일 경로가 아니다.
- 랩의 프로젝트 루트는 랩 실행 cwd(패키지 디렉터리)다. `Projects.add`는 실존하는 디렉터리만 등록하므로 존재하지 않는 임시 `project` 폴더 등록은 `ProjectRootRejected(not_found)`로 거부된다. 임시 스토리지 루트(`node_modules/.vp-tmp`)는 패키지 루트와 겹치지 않아 `overlaps_storage`도 피한다.
- `MemorySearch.tuned`는 `SearchTuning`(trigram 텍스트 채널 on/off 등)만 바꾼다. 벡터 채널은 튜닝과 무관하게 항상 시도되므로, 임베더 없는 스테이지(fts-only·morph-only)의 `degraded vector`와 `unindexed > 0`은 설계된 정상 상태다. 랩 판정은 이 스테이지들을 고장 판정에서 제외한다.
- 태그드 스키마 에러(`Schema.TaggedError`)의 `message`는 빈 문자열이다. 실패 사유를 사용자에게 보여줄 때는 `Error.message` 대신 태그와 필드(예: `Cause.pretty` 꼬리)를 렌더링한다.

## compatible 어댑터의 run id와 bound run 전달 실패 (2026-10-21)

- `@tanstack/openai-base`의 chat-completions 어댑터는 `options.runId`를 무시하고 자기 id(`openai-compatible-…`)로 `RUN_STARTED`·`RUN_FINISHED`를 냈다. Goal에 묶인 run의 durable 전달 로그는 다른 run id의 lifecycle 이벤트를 `run_mismatch`로 거부하므로, compatible 모델로 Goal을 실행하면 첫 이벤트에서 전달이 끊겼다. responses 어댑터·Anthropic 어댑터처럼 `options.runId ?? generateId(...)`를 쓰도록 `patches/@tanstack__openai-base@0.11.1.patch`로 고친다.
- (2026-11-04 수정: receipt를 없앴으므로 `run_record_failed`는 더 생기지 않는다. "Goal run의 출력은 delivery 로그에만 둔다" 참고.) bound run의 출력 기록(`workflow_run_events`)이나 실행 스트림이 실패하면 메시지 없는 태그드 오류를 SDK로 던지지 않는다. 서버가 실패를 태그·사유로 로그에 남기고 `run_record_failed`(기록 실패) 또는 `run_failed`(실행 스트림 실패) 코드의 `RUN_ERROR`로 전달을 끝낸다. 던지면 SDK가 "Unknown error occurred"로만 기록한다.

## 칸반 보드 목록 접근 경로 (2026-10-21)

- 보드는 대화마다 하나이고 그 대화의 채팅 안에서만 열 수 있었다. 사이드바 "판단 대기" 아래에 "칸반 보드"를 두어 프로젝트의 모든 대화 보드를 한 목록으로 보고, 고르면 그 대화로 이동해 보드를 연다(`?board=1`). 대화를 사이드바에서 바꾸면 `board`·`card` 쿼리는 사라진다.
- 목록은 `GET /api/projects/:project/boards`(`Boards.list`)로 읽는다. Plan이 있는 보관하지 않은 대화만 담고, 카드 본문 대신 열별 카드 수·Plan 상태·버전·마지막 저장 시각·칸반 실행 여부를 준다. 칸반 실행 여부는 세션의 현재 Goal에 `active`인 `kanban_goals` 행이 있는지로 본다. 실행 중인 보드가 먼저, 그다음 최근 저장 순이다.
- 목록은 세션 `run-state` 이벤트(보드 변경)와 프로젝트 `sessions` 이벤트(제목·보관 변경)로 다시 읽는다.

## 태그 유니온은 생성자·match·guards로만 다룬다 (2026-10-21)

- 사용자 결정: 코드에서 `_tag` 토큰을 손으로 쓰지 않는다. 분기만이 아니라 정의·생성·검사까지 Effect가 주는 함수로 한다. 2026-10-20의 "match를 기본으로" 결정을 넓힌 것이다.
- TS 유니온은 `Data.TaggedEnum<{...}>` 타입과 같은 이름의 `Data.taggedEnum<X>()` 값으로 정의한다. 생성은 `X.A({...})`, 분기는 `X.$match`, 검사는 `X.$is("A")`.
- Schema 유니온은 `Schema.TaggedUnion({ A: {...}, B: {...} })`로 정의한다(`toTaggedUnion("_tag")` 문자열도 쓰지 않는다). 생성은 `X.cases.A.make({...})`, 분기는 `X.match`/`matchOrElse`, 검사는 `X.guards.A`/`isAnyOf`. `Schema.TaggedError`의 `reason` 유니온도 같다.
- Effect 자체 타입은 그 모듈의 함수(`Exit.isFailure`, `Result.isSuccess`, `Cause.isFailReason`, `Effect.catchTag`/`catchReason`, `Predicate.isTagged`)를 쓴다.
- 남길 수 있는 곳은 제네릭 제약 `E extends { readonly _tag: string }`과 외부 라이브러리 타입에 맞춰야 하는 경계뿐이다.
- 적용은 Orca orchestration으로 범위를 디렉터리별로 나눠 두 웨이브(정의 → 사용처)로 일괄 진행했다.

## 판별 키가 다른 도메인 유니온도 `_tag`로 통일한다 (2026-10-21)

- 사용자 결정: 우리 도메인 유니온이 `status`·`verdict`·`kind` 같은 키로 판별하던 것(`Schema.Union([...]).pipe(Schema.toTaggedUnion("status"))`)도 `_tag` 키의 `Schema.TaggedUnion`으로 바꾼다. Effect 헬퍼(`Match.valueTags`, `Effect.catchTag`, `Predicate.isTagged`)가 전부 `_tag`에만 붙기 때문이다. 케이스 이름은 기존 판별 값을 그대로 둔다.
- 상대가 외부 소프트웨어인 형식(OAuth 응답, 공급자 API·SSE 이벤트, ACP 프로토콜, Claude Code·Codex 가져오기 파일, Discord webhook, MCP 설정 파일)은 우리 유니온이 아니므로 바꾸지 않는다. 양쪽이 모두 이 저장소 안인 전송 형식(apps/agent 브라우저 ↔ 서버 라우트 본문, native-search 워커 스레드 프로토콜, full-loop 워커 RPC)은 우리 것이므로 양쪽을 함께 바꾼다. 유니온 판별이 아닌 단순 열거 필드(`status: Schema.Literals([...])` 한 구조체의 상태 값)는 대상이 아니다.
- improve의 `index.json`은 0.0.17이 `status` 키로 썼다. 읽을 때 `SchemaError`는 "기록된 스캔 없음"으로 보고 다음 스캔이 다시 쓴다. 모델 답 JSON의 판별 키도 `_tag`다.
- `FullLoopOwnerReply`는 SQLite `owner_rpc_operations.reply_json`에 `type` 키로 영속되는 `OwnerRpcReply`와 같은 값이라, ledger의 저장 행 호환을 포함해 별도 웨이브에서 함께 바꾼다.
- 워크플로 저장소가 쓰는 값은 손으로 쓴 JSON 리터럴이 아니라 엔진이 읽는 코덱(`Schema.toCodecJson(Schema.Exit(...))`)으로 인코딩한다. 코덱의 형식이 바뀌면 저장값도 같이 따라간다.
- `X.make(...)`는 유효한 값에만 쓴다. `disableChecks`로 검사를 끄지 않고, 값을 구성 단계에서 검사 조건에 맞게 만든다(충돌 해결 카드 제목은 trim한 뒤 `Resolve conflicts:` 접두어를 붙인다).

## 프로젝트 전체 칸반 보드 (2026-10-21)

- 보드 모양은 "프로젝트 보드를 한 보드로 합치고 카드를 다른 대화로 옮기기 (2026-10-22)"에서 줄(lane) 방식에서 한 보드로 바뀌었다. 아래의 진입 경로·`BoardSurface`·서버 읽기 경로·peek 키는 그대로다.
- 사용자 결정: 칸반 보드의 목적은 프로젝트의 모든 Plan을 한곳에서 관리하는 것이다. 대화마다 보드를 따로 열어야 하는 구조("칸반 보드 목록 접근 경로 (2026-10-21)"의 목록)는 전체 보드로 바꾼다.
- 사이드바 "칸반 보드"는 목록 Sheet 대신 전체 폭 프로젝트 보드(`?boards=1`)를 연다. 보드는 대화(Goal)마다 한 줄(lane)이고, 줄마다 같은 7개 열을 둔다. 줄 순서는 목록과 같다(실행 중인 보드 먼저, 그다음 최근 저장 순). 줄은 접을 수 있고, 줄 헤더에 대화 제목·Plan 상태·버전·완료 수·보드 루프 상태·판단 대기·변경 요청 대기, "칸반으로 실행"·"카드 추가"·"대화 열기"를 둔다. "대화 열기"는 그 대화로 이동해 자기 보드(`?board=1`)를 연다.
- 줄 하나는 그 대화의 보드 그대로다. 세션 보드 Sheet의 본체(열·드래그 의도·요청 중 표시·카드 peek·수정 요청 안내·거절 알림)를 `BoardSurface`로 떼어내 세션 보드와 프로젝트 보드의 줄이 같은 컴포넌트를 쓴다. 카드 이동·편집·판단 응답은 그 카드의 세션 API로 가고, 서버가 그 세션의 lease를 확인한다(다른 창이 쓰는 대화면 423 `session_in_use`로 거절되어 알림으로 보인다).
- 서버는 바꾸지 않았다. 줄의 헤더는 `GET /api/projects/:project/boards`(`Boards.list`)에서, 카드는 줄마다 `GET /api/sessions/:session/board`·`/kanban`에서 읽고, 판단 대기는 프로젝트 inbox(`/api/projects/:project/decisions`)를 세션별로 나눈다. 페이지가 `/api/events`(모든 세션 이벤트)를 구독하므로 다른 대화의 `run-state` 이벤트로도 그 줄만 다시 읽는다. 열린 줄 수만큼 보드 요청이 가지만, 한 줄은 그 대화 보드를 열 때와 같은 비용이고 바뀐 대화의 줄만 다시 읽는다.
- 카드 peek는 `?boardCard=<sessionId>:<cardId>`다. 세션 id는 UUID라 첫 콜론으로 나누고, 카드 id에는 어떤 문자도 올 수 있다. 세션 보드의 `?card`와 키를 나눠 두 보드가 같은 URL에서 섞이지 않게 한다. 프로젝트를 바꾸면 `boards`·`boardCard`도 지운다.
- 드래그 순서 변경은 줄 안에서만 일어난다(줄마다 DndContext가 따로 있어 Goal 사이 순서 섞임이 없다). 열 접기는 브라우저 저장값을 모든 줄이 함께 쓴다.

## 프로젝트 보드를 한 보드로 합치고 카드를 다른 대화로 옮기기 (2026-10-22)

- 사용자 결정: 프로젝트 보드는 대화마다 줄을 두지 않고 7개 열 하나에 모든 Plan의 카드를 함께 보여준다. 카드마다 어느 대화(Goal)의 카드인지 표시하고, 헤더의 대화 칩으로 보이는 대화를 고른다(아무것도 고르지 않으면 전부). 대화별 상태·동작(Plan 상태·버전·완료 수·보드 루프·판단 대기·변경 요청 대기, "칸반으로 실행"·"카드 추가"·"대화 열기", 칸반이 돌 때는 Goal 우선순위)은 접이식 패널에 둔다.
- (대체됨: "전역 카드 순서 (2026-10-22)") 처음에는 순서를 Goal 안에서만 두고 다른 대화의 카드 위 드롭을 거절했으며, Goal 사이 비중은 우선순위 가중치로 정했다.
- 카드 이관(`BoardIntent.Transfer`): 카드는 같은 프로젝트에서 Plan이 있는 다른 대화의 Plan으로 옮길 수 있다. 옮긴 카드는 대상 Plan의 새 초안이 된다: 새 id를 받고, 의존은 끊기며, backlog/ready에서 다시 시작한다. 제목·설명·완료 조건·결과·경계·위험·필요한 근거·사람 판단 등 계약 필드는 따라가고, 지금까지의 작업은 원래 카드의 브랜치에 남는다. 원래 Plan에서는 카드가 취소된다. 두 대화의 `run-state` 이벤트를 모두 올려 두 보드가 다시 읽힌다.
- 이관 허용 범위: 시작하지 않았거나(backlog/ready) 막힌(blocked) 카드만. 실행 중(`card_running`)·판단 대기(`card_waiting`)·완료(`card_finished`)·다른 카드가 의존하는 카드(`card_has_dependents`), 같은 Plan·다른 프로젝트·Plan 없는 대상(`transfer_target_invalid`)은 거절한다. 거절 사유마다 보드 알림 문구를 둔다.
- 화면: 이관은 카드 peek의 "다른 대화로 옮기기"에서 대상 대화를 고르고 확인 Dialog를 거쳐 보낸다(드래그로는 하지 않는다. 다른 대화 카드 위 드롭이 순서 변경인지 이관인지 모호해서다). 응답 전까지 떠나는 카드는 "요청 중"으로 표시하고 제자리에 둔다(`PendingMove.Leaving`). 성공하면 peek가 닫힌다.
- 구조: `BoardSurface`는 여러 Plan(`SurfaceBoard[]`)을 받아 카드를 `sessionId:cardId` 키의 `BoardItem`으로 다루고, 요청은 대화를 지정하는 `useBoardsKanbanMutation`·`useBoardsEditMutation`으로 보낸다. 세션 보드 Sheet는 Plan 하나짜리 같은 surface다. 카드별 드롭 규칙은 그 카드 Plan의 컨텍스트로 판정한다.
- URL: 세션 보드로 들어가는 모든 진입점(채팅 요약의 보드 열기, 판단 inbox의 카드 보기, 프로젝트 보드의 대화 열기)은 `boards`·`boardCard`를 지우고, 프로젝트 전환(선택·추가·숨기기)은 `board`·`card`도 함께 지운다. 한 URL에는 보드 하나만 열린다.

## 전역 카드 순서 (2026-10-22)

- (대체됨: "우선순위 트리 (2026-10-22)". 같은 날 되돌렸다. `kanban_card_ranks`는 다음 마이그레이션에서 지운다.)
- 사용자 결정: 순서를 Goal 안에만 두면 "여러 Goal을 병렬로 돌린다"는 목적과 어긋난다. 프로젝트의 모든 Goal 카드를 한 전역 순서에 두고, 보드에서 대화 사이로도 끌어 순서를 바꾸며, 스케줄러는 Goal별 round-robin 대신 그 순서로 다음 카드를 고른다.
- 저장: `kanban_card_ranks(project_id, session_id, card_id, rank)`. 사람이 카드를 끌 때마다 프로젝트 전체 순서를 다시 매겨 저장한다. 행이 없는 카드는 Plan에서 바로 앞 카드를 따라가고(새 카드가 앞 카드 뒤에 들어가도록), 순위 있는 카드가 하나도 없는 Plan은 순위 있는 카드 뒤에 Goal 우선순위(high→normal→low), 그다음 대화 생성 순으로 들어간다. Plan 안 순서는 항상 Plan 순서를 따른다(`kanban/card-order.ts` `mergeByRank`).
- 스케줄러(`ProjectScheduler.grant`): 각 Goal의 look이 시작할 수 있는 카드 목록을 보고하면, 빈 슬롯(전역 상한 − 실행 중)을 프로젝트 전역 순서의 앞 카드부터 준다. 다른 Goal의 카드가 뽑히면 그 Goal을 깨운다. 순차 모드 Goal은 한 번에 하나, 다른 Goal의 merge를 기다리는 Goal은 슬롯을 잡지 않는다. 프로젝트가 여럿이면 프로젝트끼리 번갈아 준다. Goal 우선순위 가중치(`priorityWeight`)는 없앴다.
- 드래그(`BoardIntent.Reorder{cardId, at, atSessionId?}`): 같은 열 안에서 어느 대화의 카드 위에 놓아도 된다. 카드는 전역 순서에서 `at`의 자리로 가고, 그 투영으로 자기 Plan 안 위치가 바뀌면 `MoveCard`로 Plan도 고친다. 열이 다르면 `reorder_across_columns`, 같은 프로젝트가 아닌 대화나 없는 카드면 `card_missing`. 열 자체에 놓으면 그 열(보이는 모든 대화)의 마지막 카드 뒤로 간다.
- 화면: `GET /api/projects/:project/boards`가 대화마다 `ranks`(카드 id → 전역 순서 인덱스)를 주고, 프로젝트 보드는 그 순서로 카드를 보인다. 세션 보드 Sheet(Plan 하나)는 Plan 순서 그대로다. Goal 우선순위 Select는 남기되, 뜻은 "아직 순위 없는 그 Goal 카드가 전역 순서에 들어가는 자리"다.
- 이관(Transfer)은 그대로 peek에서만 한다. 드래그는 순서, 이관은 Plan을 바꾸는 일이라 나눈다.

## 우선순위 트리 (2026-10-22)

- 사용자 결정: 칸반의 목적은 "여러 개의 Plan을 적절한 우선순위로 잘 돌려주는 LLM Task 오케스트레이터"다. 우선순위는 실행할 예정인 것의 계층이며, 전체가 트리 구조여야 하고, 새 Plan이 들어올 때 그 계층을 바꿀 수 있어야 한다. 돌리는 중에도 바꿀 수 있어야 한다. "전역 카드 순서 (2026-10-22)"는 이것으로 대체한다.
- 트리: 프로젝트 → Goal(대화) → 카드. 프로젝트 순서(`kanban_project_ranks`)와 프로젝트 안 Goal 순서(`kanban_goal_ranks`, 대화 단위)는 사람이 정하고, 카드는 Plan 순서를 따른다. 자리를 정하지 않은 프로젝트·Goal은 정한 것들 뒤에 생성 순으로 선다(`kanban/goal-order.ts`, `GoalOrder`). Goal 우선순위 high/normal/low와 `SetPriority`는 없앴다(`kanban_goal_schedules.priority` 열은 남지만 읽지 않는다).
- 스케줄러(`ProjectScheduler.grant`): 각 Goal의 look이 시작 가능한 카드를 보고하면, 빈 슬롯(전역 상한 − 실행 중)을 트리 순서의 첫 카드부터 준다. 앞 Goal이 슬롯을 다 못 쓰면 다음 Goal이 받아 병렬이 된다. 다른 Goal의 카드가 뽑히면 그 Goal을 깨운다. 순차 모드 Goal은 한 번에 하나, 다른 Goal의 merge를 기다리는 Goal은 슬롯을 잡지 않는다. 순서를 바꾸면 그 프로젝트(프로젝트 순서면 전체) 보드가 다시 look한다.
- API: `POST /api/projects/:project/kanban`은 `SetProtectedBranches`·`MoveGoal{sessionId, before}` 태그 명령을 받고 `{protectedBranches, goalOrder}`를 돌려준다. `POST /api/settings/kanban`은 `SetConcurrency`·`MoveProject{projectId, before}`를 받고 `{configured, effective, projectOrder}`를 돌려준다. `before`는 그 앞에 둘 대상, null은 맨 뒤. `GET /api/projects/:project/boards`의 행마다 `rank`(Goal 순서 인덱스)를 준다.
- 보드: 프로젝트 보드에는 실행 중(`executing`)인 Plan의 카드만 올린다. 실행 전·완료 Plan은 헤더에 "보드 밖 Plan: 이름 (상태)"로 세션별로 이름만 보이고 누르면 그 대화로 간다(세션당 Plan은 하나라 세션별 목록이면 충분하다). 카드는 Goal 순서, 그 안에서 Plan 순서로 보인다. 대화별 상태 패널의 각 줄에 위로/아래로 버튼이 있어 Goal 순서를 바꾼다(새 Plan은 맨 아래로 들어와 바로 위로 올릴 수 있다). 카드 드래그 순서 변경은 같은 대화 안에서만 되고, 다른 대화 카드 위에 놓으면 거절하며 대화 순서는 패널에서 바꾸라고 안내한다. 이관(Transfer)은 그대로 peek에서 한다.
- 설정: "칸반 실행" 페이지에 프로젝트 순서 목록(위로/아래로)을 둔다. 여러 프로젝트의 보드가 동시에 돌 때 빈 슬롯은 위 프로젝트부터 간다.

## Node 고정판은 보안 릴리즈로 올린다 (2026-10-22)

- `.node-version`을 26.8.2에서 26.12.1(2026-10-21 보안 릴리즈)로 올린다. CI는 `setup-vp`가 이 파일을 읽어 같은 판을 쓰고, 최신판을 따로 확인하는 입력은 두지 않는다. `package.json`의 `engines.node`도 같은 하한으로 맞춘다.
- 이후 Node 보안 릴리즈가 나오면 같은 방식으로 `.node-version`만 올린다. 과거 측정 기록 문서의 버전 표기는 그대로 둔다.

## Node 플랫폼 서비스는 프로세스당 한 번 만든다 (2026-10-22)

- 백엔드 로그의 `MaxListenersExceededWarning: 11 end listeners added to [Socket]`은 `NodeServices.layer`에 든 `NodeTerminal.layer`가 빌드될 때마다 `process.stdin.once("end", …)`를 붙이는데, 서버 진입점과 SDK Promise 경계 모듈 11곳이 각자 `ManagedRuntime.make(NodeServices.layer)`로 그 레이어를 따로 만들고 끝까지 닫지 않아서 생겼다.
- `memory-agent/node-platform`에 `nodePlatformLayer`(FileSystem·Path·Crypto·Stdio·ChildProcessSpawner, Terminal 제외)와 프로세스당 하나의 런타임 `nodePlatform`을 둔다. 서버 진입점(`server/*.ts`)과 SDK Promise 경계(`oauth/node-runtime.ts`, `runtime/keyring.ts`)는 이 런타임을 쓰고, 조합 루트(`memoryAgentLayer`)·앱 런타임·설치기 레이어는 이 레이어를 provide한다. 이 프로세스는 Terminal을 읽지 않으므로 넣지 않는다.
- 새 SDK 경계 모듈은 `ManagedRuntime.make(NodeServices.layer)`를 만들지 않고 `nodePlatform`을 가져다 쓴다. 별도 프로세스(dev 스크립트, 패키징 스크립트, profile 도구, 테스트)는 각자 한 번만 빌드하므로 `NodeServices.layer`를 그대로 둔다.

## 설정 파일의 옛 gpuCheck는 읽을 때 한 번 다시 쓴다 (2026-10-22)

- 사용자 결정: 0.0.17까지의 `gpuCheck.status` 형식을 계속 읽어 주는 대신 마이그레이션으로 처리한다. `config.json`에 그 형식이 있으면 `GlobalConfig.read`가 `_tag` 형식으로 바꿔 바로 다시 쓰고, `Settings` 스키마는 현재 형식(`GpuCheck`)만 안다. 공급자 없는 모델 설정을 `provider: "openai"`로 채우던 보정도 같은 자리에서 함께 쓴다.
- 설정 파일의 마이그레이션은 이렇게 읽는 자리에서 옛 형식을 알아보고 한 번 다시 쓰는 방식으로 한다. SQLite처럼 단계 목록을 두지 않는다.

## `_tag`를 직접 읽는 자리는 함수 뒤로 보낸다 (2026-10-22)

- 오류의 태그로 로그·리포트·저장 요약을 만드는 코드는 `runtime/failure-tag.ts`의 `tagOf`·`tagOfUnknown`·`reasonTagOf`만 쓴다. `_tag` 프로퍼티를 읽는 곳은 이 모듈뿐이다. 제네릭 제약 `E extends { readonly _tag: string }`은 남는다.
- 워크플로의 이름은 `owner-workflow-engine.ts`의 `workflowName(workflow)`로 얻는다. effect/workflow의 `Workflow`는 이름을 태그로만 주므로 그 경계를 이 함수 하나에 둔다.
- `POST /api/sessions/:session` 본문은 `Archive`·`Delete`·`Phase`·`Control` 태그 유니온이다. 서버는 `Schema.TaggedUnion`, 브라우저는 같은 이름의 `Data.TaggedEnum`으로 만든다(kanban 라우트와 같은 방식). 모양으로 구분하던 본문(`{ archived }`, `{ delete: true }`, `{ phase }`, `{ workflowAction }`)은 더 받지 않는다.
- 남는 `_tag` 글자는 SQL/JSON 경로 문자열, 모델 프롬프트 JSON, 영속 포맷 fixture, `PlatformError.systemError` 입력, 주석뿐이다. 외부 형식이거나 라이브러리 경계라 그대로 둔다.

## 끝난 Plan은 지우지 않고 닫는다 (2026-10-22)

- 사용자 결정: 다른 에이전트나 대화가 이미 한 일의 Plan이 보드에 남는 문제는 Plan을 지워서 풀지 않는다. 이미 만들어진 Plan을 재검토해서, 남은 일을 다시 짜거나(`update_plan`) 통째로 닫는다. 준비 단계(draft/ready) Plan도 닫을 수 있고, AI도 닫을 수 있으며, 사용자 요청으로 닫는 경로도 둔다.
- Plan 상태에 `closed`를 더한다. 완료(`completed`)와 달리 완료 근거·검증 없이 끝난 상태다. 닫으면 done 카드는 근거와 함께 남고, 나머지 카드는 blocked로 남으며 보류(hold)가 풀린다. Plan 버전은 그대로다. 실행(execute)·검증(verify) 중이었으면 워크플로는 Plan 단계로 돌아가고, 원장에 `plan_closed`(이유 포함)와 단계 변경이 남는다. 닫힌 Plan은 완료된 Plan처럼 보드 편집을 `plan_closed`로 거절하고, `update_plan`으로 새 버전을 짜는 것은 그대로 된다.
- 사용자 경로: 대화 보드 Sheet의 "계획 닫기" → 확인 Dialog → `BoardEdit.ClosePlan{planVersion}`. 본 버전이 낡았으면 `plan_version_conflict`로 거절한다. 작성자는 `User`로 기록된다.
- AI 경로: `close_plan{reason}` 도구를 Plan·Execute·Verify 단계에 준다. `update_workflow_progress`는 Plan 단계에 없어서 준비 단계 Plan을 닫을 수 없기 때문에 따로 둔다. 작성자는 그 run의 `Orchestrator`다.
- 칸반: 보드 루프가 닫힌 Plan을 보면 그 Goal의 실행 중 카드 agent와 통합을 멈추고, 보드를 stopped로 바꾸고, 사람 판단 대기를 `card_stopped`로 닫고 스케줄러에서 뺀다. 사용자 경로는 저장 뒤 루프를 바로 깨우고, AI 경로는 다음 look(최대 poll 간격)에 처리된다. 끝난 작업트리 정리는 Goal이 바뀔 때(Superseded)와 같이 하지 않는다.
- 프로젝트 보드 목록(`Boards.list`)은 완료되거나 닫힌 Plan을 빼고 돌려준다. "우선순위 트리 (2026-10-22)"의 "보드 밖 Plan"에는 이제 실행 전 Plan만 보인다. 끝난 Plan은 자기 대화의 보드와 워크플로 패널에서 "완료"·"닫음"으로 계속 보인다.

## Goal을 실행한 대화는 아직 지우지 않는다 (2026-10-23)

- 임시 결정이다. Goal을 실행한 대화를 지우려면 그 Goal 기록(`workflow_goal_instances` catalog, run binding, owner RPC 영수증, read recovery, Goal worker 세대·native artifact)도 지워야 한다. 그런데 이 기록은 트리거와 NO ACTION 외래 키로 불변이게 만들어져 있어, 대화 삭제의 cascade가 `goal instance is immutable`에 막혀 실패했다. 실패한 삭제가 남자 시작 복구가 매번 같은 오류로 채팅 서비스 전체를 멈췄다.
- 이 기록을 영수증까지 지울지, 대화는 묘비로 남길지 정하기 전까지 Goal을 실행한 대화의 삭제는 `goal_history`로 막는다. 요청은 실행을 멈추거나 작업을 지우기 전에 409로 거절한다. 이미 기록된 삭제는 finalize가 `blocked`/`goal_history`로 바꾸고, 그 대화의 작업은 지우지 않는다. 보관은 그대로 할 수 있다.
- 시작 복구(`recoverLifecycleOperations`)는 lifecycle 작업 하나가 실패해도 `work_trace_lifecycle_not_recovered` 로그만 남기고 나머지 작업과 서비스 시작을 계속한다. 실패한 작업은 다음 시작에 다시 시도한다.
- 대화 삭제는 노드마다 13개 문장을 돌리지 않고, 표마다 한 문장으로 그 대화의 노드를 지운다. `imported_nodes(node_id)`에 인덱스가 없어 노드 하나를 지울 때마다 FK 검사가 14.7만 행을 다 읽었다. 그래서 16,372노드 대화가 몇 분 동안 쓰기 락을 쥐었고, import 워커가 `database is locked`로 실패했다. 인덱스(schema 71)와 집합 삭제를 넣은 뒤로 9,740노드 대화가 5초에 지워진다.
- `goal_history` 차단은 "Goal을 실행한 대화를 지우면 Goal 기록도 같이 지운다 (2026-10-25)"로 바뀌었다. 시작 복구와 집합 삭제는 그대로다.

## 시스템 프롬프트와 도구 설명은 규칙을 한 곳에만 둔다 (2026-10-24)

- 사용자 결정: 시스템 프롬프트와 도구 목록을 줄인다. 순서는 측정 → 중복 제거 → 필요할 때만 주는 안내 → 상태에 따른 도구 노출 → 드물게 쓰는 도구의 lazy 로딩이다. 프롬프트 캐시를 깨지 않는 것부터 한다.
- 측정은 `eval:prompt-overhead`로 한다. 공급자 없이 새 프로젝트의 첫 턴 요청을 만들어 시스템 블록·도구별 o200k_base 토큰을 센다. 시작점은 총 7,176(시스템 2,353, 도구 4,746, 도구 29개)이다.
- 규칙은 한 곳에만 둔다. 한 도구의 동작·인자 의미는 그 도구 설명에, 여러 도구에 걸친 원칙(증거는 단서다, 도구 결과는 승인이 아니다, 위임 전략)은 시스템 프롬프트에 둔다. 인자 annotation은 설명을 되풀이하지 않는다. 셸 샌드박스 세부는 `save_shell_skill`·`run_skill` 설명과 `shell-skill-writing` 스킬에만 있다.
- `memoryInstructions` 없이 메모리 도구를 쓰는 BTW 스레드는 도구 설명에서 빠진 근거 규칙(변경은 해석이다, `no_recorded_change`는 유효성 증명이 아니다)을 자기 프롬프트에 한 줄로 갖는다.
- 중복 제거 뒤 총 6,676(시스템 2,002, 도구 4,597)이다.
- 필요할 때만 쓰는 안내는 시스템 프롬프트에 두지 않고, 그 안내가 필요한 순간에 읽히는 곳에 둔다. 앱 설정 파일 목록은 builtin 스킬 `app-settings`로 옮기고, 작업 공간 안내에는 저장소 경로와 "그 폴더는 파일 도구·셸 스킬이 열지 않는다"는 한 줄만 남긴다. 스킬을 어떻게 대할지(지침이지 허가가 아니다, 딸린 파일을 읽는 도구)는 목록이 아니라 `read_skill` 결과의 `note`에 싣는다. builtin 스킬의 파일(LICENSE 등)은 읽으라고 하지 않는다.
- AGENTS.md가 하나도 없는 프로젝트에는 AGENTS.md 안내 블록을 싣지 않는다. 루트 문서나 하위 문서가 있을 때만 그 부분을 싣는다.
- 이 단계 뒤 총 6,165(시스템 1,491, 도구 4,597)이다.
- 도구 목록은 run 시작 때 상태로 정하고 run 안에서는 바꾸지 않는다. full-loop worker는 미들웨어가 도구를 바꾸는 것을 `ToolReplacement`로 거절하고, run 중간에 바뀐 도구 목록은 프롬프트 캐시도 깬다. 그래서 같은 run 안에서 필요해질 수 있는 도구(subagent 후속, 백그라운드 결과)는 늘 둔다.
- `promote_memory_candidate`는 프로젝트에 채택된 final-answer claim이 있을 때만, `use_promoted_memory`는 저장된 프로젝트 메모리가 있을 때만 준다(`KnowledgePromotions.promotionState`). 둘 다 이전 run의 결과에만 작용하기 때문이다. 상태를 못 읽으면 둘 다 준다. 빠진 도구의 규칙 줄은 `memoryInstructions`에서도 뺀다. subagent에는 지금처럼 둘 다 주지 않는다.
- 이 단계 뒤 총 5,793(시스템 1,419, 도구 4,297, 도구 27개)이다.
- 드물게 쓰는 프로젝트 밖 파일 도구 다섯 개(`list_outside_files`·`read_outside_file`·`search_outside_file`·`write_outside_file`·`delete_outside_file`)는 TanStack lazy 도구로 보낸다(`tools/lazy.ts`의 `lazily`). 요청에는 이름만 가고, 모델이 `__lazy__tool__discovery__`로 요청하면 그 run부터 설명·스키마가 붙는다. discover한 도구는 대화 기록에서 다시 찾아 다음 run에도 붙는다. 그 도구 목록 변경은 캐시를 한 번 깬다. 승인·자동 검토는 이름으로 걸리므로 그대로다.
- full-loop worker는 도구를 이름·설명·스키마로만 옮기므로 lazy가 빠지고 모두 그대로 보낸다. 동작은 같고 줄어들지만 않는다.
- discover 호출과 결과는 일이 아니므로 메모리 노드로 남기지 않는다. 화면에는 "도구 불러오기"로 보인다.
- 이 단계 뒤 총 5,188(시스템 1,421, 도구 3,690, 도구 23개)이다. 시작점 7,176에서 28% 줄었다.
- 사용자 결정: `get_subagent_report`는 없애고 `get_subagent_reports`(attempt 하나도 받는다)로 합친다. 옛 이름은 기록된 것을 읽는 자리에만 남는다: 중단된 run의 읽기 복구(`owner-read-recovery`), 과거 run 판정의 읽기 도구 분류(`effects.ts`의 `retiredToolEffects`), 오래된 대화의 compaction 미리보기.
- 사용자 결정: 칸반 보드를 바꾸는 도구 일곱 개(split·merge·cancel·move·requeue·settle_change_request·apply_goal_change)는 `edit_kanban_board` 하나로 합친다. 입력은 `edit` 태그 유니온이다(`Split`·`Merge`·`Cancel`·`Move`·`Requeue`·`SettleChangeRequest`·`ApplyGoalChange`). 그냥 합치면 `CardDraft` 스키마가 유니온 갈래마다 인라인돼 오히려 커져서(1,822 → 1,904), `CardDraft`에 `identifier`를 붙여 JSON Schema 정의로 한 번만 싣는다. 칸반 도구는 1,822 → 1,626 토큰, 8개 → 2개다.
- 사용자 결정: `message_subagent`는 없애고 `run_subagent`에 선택 인자 `agent`를 둔다. `agent`가 있으면 그 이름의 helper에게 보내고(새 이름이면 만든다), 없으면 일회성 자식이다. 입력은 최상위 유니온이 아닌 객체 하나라 codex dynamic tool 스키마 제약(위 "fx 방식" 결정이 두 도구로 나눈 이유)에 걸리지 않는다. `ownership`·`acceptanceCriteria`는 그 작업의 조건이므로, 일회성 자식에서는 지금처럼 지침에, 이름 있는 helper에서는 그 메시지에 붙인다(helper의 지속 지침을 바꾸지 않기 위해). 옛 이름은 기록된 호출의 화면 라벨에만 남는다. 이 단계 뒤 총 5,051(도구 21개)이다.
- 드물게 쓰는 도구 네 개도 lazy로 보낸다: `save_shell_skill`(한 번 저장한 셸 스킬은 `run_skill`로 다시 쓴다), `resume_subagent`(실패·중단된 작업에만), `cancel_background_task`, `delete_file`. 모델이 discover 없이 부르면 TanStack이 discover하라는 오류를 돌려주므로 한 번 더 왕복할 뿐이다. 승인·자동 검토·Verify 단계의 도구 선별은 이름으로 걸리므로 그대로다. `run_skill`과 `get_background_result`는 빌드·테스트에 늘 쓰므로 그대로 둔다.
- 테스트의 스크립트 모델(`ScriptedTextAdapter`)도 실제 모델처럼 lazy 도구를 먼저 discover하고 부른다. responder는 자기가 원하는 호출만 쓰고, 어댑터가 만든 discover 호출은 responder가 보는 대화에서 빠진다.
- 이 단계 뒤 총 4,316(시스템 1,418, 도구 2,821, 도구 17개)이다. 시작점 7,176에서 40% 줄었다.
- 첨부 이미지 안내(`attachmentInstructions`, "#1"은 첫 이미지)는 대화에 이미지가 있을 때만 싣는다: 이번 턴에 붙었거나, 이 세션의 사용자 노드에 연결된 첨부가 있을 때(`Attachments.inSession`). 페이지는 새 턴만 보내고 이전 대화는 서버 저장소가 채우므로 요청 메시지만 보면 이전 이미지를 놓친다. 이미지가 처음 붙는 run에서 프롬프트 캐시가 한 번 깨진다. 상태를 못 읽으면 싣는다. 이 단계 뒤 총 4,256이다.

## 결과가 바뀌지 않는 도구 호출 반복은 멈춘다 (2026-10-24)

- 사용자 결정: 같은 도구를 같은 인자로 불러 같은 결과가 연달아 나오면 반복으로 보고 멈춘다. 기다리는 도구(`get_background_result`·`wait_subagents`)는 같은 답이 곧 기다림이라 세지 않는다. 계기는 2026-10-22 run 하나가 `read_tool_result`를 같은 id·offset으로 731번 불러 모델 호출 862번, 입력 토큰 1.27억 개를 쓰고 사용자가 멈출 때까지 29분 돈 일이다. 실행 횟수 제한은 두지 않는다는 2026-10-13 결정("순환이나 무한 작업을 감지한다")을 따른다.
- `repeatGuard`(`tools/repeat-guard.ts`)가 run 하나를 맡는다. 같은 호출이 같은 결과를 세 번 연달아 돌려주면, 다음 같은 호출은 실행하지 않고 `{ error: "repeated_tool_call", cause, detail }`을 결과로 준다(같은 결과를 이미 받았으니 그 결과를 쓰거나, 인자를 바꾸거나, 답하라는 안내). 그 run에서 두 번째로 거절할 일이 생기면, 그 도구 단계가 끝난 뒤(모든 호출에 결과가 있을 때) 다음 모델 호출 전에 run을 `repeated_tool_call` 실패로 끝낸다. 다른 호출이 끼면 셈을 새로 시작한다.
- 결과 비교에서 호출마다 새로 채워지는 값(목록의 `snapshot`, 명령의 `durationMs`)은 뺀다. 그대로 두면 같은 것을 찾은 호출도 늘 달라 보인다.
- 멈춘 run은 취소가 아니라 실패로 보인다. 저장된 run에는 code `repeated_tool_call`이 남고, 화면은 그 code로 안내 문구를 고른다. 실행 중이던 화면도 같은 code의 `RUN_ERROR`를 받는다(`withShownRunErrors`가 던져진 오류를 code 있는 `RUN_ERROR`로 바꾼다). 지난 run 실패 안내(`RunNotice.failed`)는 알려진 code면 그 문구를 보이고 서버 메시지는 접어 둔다. 일반 실패(`run_failed`)는 지금처럼 메시지를 보인다.
- 메인 채팅, subagent(칸반 카드 agent·검증 포함), BTW에 건다. 승인 게이트보다 앞에 둬서 거절할 반복이 자동 검토나 사용자 승인으로 가지 않는다. subagent attempt는 `RepeatedToolCall` 실패 사유로 끝나고, 부모에게도 그 code가 간다.

## 칸반 작업트리는 계약과 git 구현을 나눈다 (2026-10-24)

- 사용자 결정: `CardWorktrees`의 계약을 `CardWorktreesApi`로 적어 두고(`kanban/worktree.ts`), git 구현은 `kanban/git-worktrees.ts`의 `gitCardWorktreesLayer`로 옮긴다. 지금까지는 service 타입을 git 구현(`make`)의 반환에서 추론해서 계약이 구현을 따라 바뀌었다. 나중에 LayerFS 같은 다른 작업트리 백엔드를 붙일 때 호출부(card-queue·orchestrator·merge-queue·board-actions)는 두고 Layer만 바꾸려는 것이다. LayerFS 연동은 LayerFS가 패키지로 배포되고 내구성 있는 저장 프로필이 생기면 다시 본다.
- 계약에서 git 용어를 뺀다. `CardWorktree`는 카드 도구가 보는 모양(`toolRoot`, `deniedRoots`)만 남기고, repository·branch·폴더 경로는 git 구현 안에만 둔다. `prepareGoal`은 값을 돌려주지 않는다. `pushGoalBranch`는 push한 브랜치 이름을 돌려주고, merge queue는 그 이름으로 pull request를 연다. 브랜치 이름 규칙(`ctx/goal/<id>`)은 git 구현만 안다.
- 충돌 해결 카드 설명에서 원래 카드의 작업이 어디 있는지 알려 주는 문장은 구현이 쓴다(`earlierWork`). git 구현은 카드 브랜치 이름과 읽기 전용 git 명령을 알려 준다. 오케스트레이터는 브랜치 이름을 모른다.
- 남겨 둔 git 용어: 실패 사유 `GitFailed`는 보드와 failure code가 쓰는 이름이라 그대로 둔다.
- 실행 모드도 같은 계약으로 고른다. 작업트리를 만들 수 없는 프로젝트의 Goal은 `sequentialWorkspace`가 맡는다. 카드는 프로젝트 자체에서 돌고(도구 루트는 프로젝트, 막는 폴더 없음), 커밋·정리·통합할 것이 없다. card-queue·orchestrator·board-actions는 `cardWorkspace(worktrees, goal.mode)`로 고른 것만 부르고, `mode === "worktree"` 분기와 `worktree: null`을 두지 않는다. 검증의 `worktree`만 카드 작업트리가 사라졌을 때 null로 남는다. Goal 브랜치 쪽(merge queue, 대상 브랜치 기록)은 worktree Goal에만 있어서 mode를 그대로 본다.
- 검증할 카드의 작업트리가 사라졌으면 사용자 프로젝트에서 검증하지 않는다. 전에는 작업트리를 못 찾으면 검증 agent가 프로젝트 자체를 읽어 다른 코드를 통과시킬 수 있었다. 이제 `present`가 `WorktreeMissing`으로 실패하고, 카드는 그 실패로 사다리를 오른다. 다음 attempt가 작업트리를 다시 lease한다(git 구현은 카드 브랜치에서 다시 만든다). 검증 입력의 `worktree`는 null이 아니다.
- 카드 agent와 검증 agent 안내는 실행 모드를 가리지 않게 쓴다. "카드의 git worktree" 대신 "이 카드가 일하는 폴더"라고 하고, 커밋은 owner가 맡는다고만 한다. sequential 카드는 프로젝트 자체에서 돌고 owner가 커밋하지 않는데, 전 안내는 git worktree와 owner 커밋을 약속했다.

## Goal을 실행한 대화를 지우면 Goal 기록도 같이 지운다 (2026-10-25)

- 사용자 결정: Goal은 대부분 사용자에게 결정을 묻지 않고 진행된다. 메모리가 붙들 근거는 어느 분기에서 Plan이 왜 바뀌었는가 같은 것이고, 실행 기록 자체는 근거가 아니다. 그래서 Goal을 실행한 대화를 지우면 그 Goal 기록도 같이 지운다. 대화를 묘비로 남겨 기록을 보존하는 안은 쓰지 않는다. "Goal을 실행한 대화는 아직 지우지 않는다 (2026-10-23)"의 `goal_history` 차단은 없앤다.
- owner RPC 영수증, read recovery, run binding, worker 세대·native artifact를 불변으로 둔 것은 끊긴 run을 이어 갈 때 부작용이 두 번 일어나지 않게 하려는 것이다. 이 기록을 읽는 코드는 모두 run이나 대화 단위로 찾아 읽는다. 대화가 지워지면 이어 갈 run도, 읽을 곳도 없다.
- 불변은 그대로 둔다. Goal catalog·worker 세대·native artifact·read recovery의 삭제 트리거는 `goal_history_purges`에 그 대화의 허가 행이 있을 때만 통과시킨다(schema 72). 대화 purge가 한 트랜잭션 안에서 허가 행을 쓰고, 지우고, 허가 행을 지운다. `nodes_immutable`이 `node_project_moves` 허가 행으로 프로젝트 이동만 통과시키는 것과 같은 방식이다.
- purge는 이 순서로 지운다: read recovery → owner RPC 영수증 → 새 Goal 요청 → run binding(run event·dispatch·uncertain 확인은 cascade) → worker 세대·native artifact → `goal_instance_id`만 들고 FK가 없는 칸반 행(cards·card attempts·card runs·decision followups·goal schedules, dependencies는 양쪽 방향) → `kanban_goal_ranks` → 카드 큐 항목 → 그 대화의 durable 실행(`owner_workflow_executions`와 cascade되는 activity·deferred·clock, human decision closure) → Goal catalog. identity·revision·`kanban_goals`·board change request는 대화 행을 지울 때 cascade로 지워진다. purge 영수증의 `purged_counts`에 `goals`를 센다.
- 지우기 전에 Goal 실행을 멈춘다. 삭제 요청은 대화의 run을 멈추기 전에 그 대화의 칸반 보드부터 멈춘다(`KanbanOrchestrator.stopSession`). 닫힌 Plan과 같이 실행 중인 카드 agent와 통합을 멈추고, 보드를 stopped로 바꾸고, 사람 판단 대기를 `card_stopped`로 닫고, 스케줄러에서 뺀다. 보드 look을 잡고 하므로 그사이 카드가 다시 시작되지 않는다. 보드 loop는 owner와 함께 채팅 서비스보다 먼저 시작되므로, 시작 복구도 끝나지 않은 대화 삭제가 있으면 그 대화의 보드를 먼저 멈춘다. 멈추지 못하면 로그만 남기고 복구를 계속한다.
- 다른 대화의 실행 중인 보드가 이 대화 Goal의 merge를 기다리면(`kanban_goal_dependencies`) 삭제를 `goal_dependents`로 막는다. 스케줄러는 사라진 Goal을 기다리지 않으므로, 지우면 merge 없이 기다림이 풀린다. 요청은 아무것도 멈추기 전에 409로 거절한다. 이미 기록된 삭제는 finalize가 blocked로 바꾸고 작업을 지우지 않는다. 의존은 기다리는 쪽 보드에서 풀 수 있다.
- 디스크에 있는 것은 지우지 않는다. 칸반 Goal·카드 브랜치와 작업트리는 사용자 저장소의 상태이고, Goal worker 자산 파일도 그대로 둔다.
- 실제 DB 복사본에서 16,372노드·Goal 1개 대화의 purge는 한 트랜잭션에 7.7초 걸렸다. 대부분은 전부터 있던 노드 삭제(FTS 3초, edge 1.5초)이고 Goal 기록은 0.8초다. import 워커가 busy_timeout(5초)에 한 번 걸려도 loop 재시도(10초부터)가 받는다.

## TanStack 패키지를 1.0으로 올림 (2026-10-24)

- 사용자 결정: `@tanstack/ai` 계열을 모두 1.0.0으로 올린다. 다른 TanStack 패키지도 최신으로 올린다(`react-query` 5.104.5, `react-virtual` 3.14.22). `@tanstack/ai-mcp` 1.0은 MCP v2 패키지를 쓴다. 그래서 `@modelcontextprotocol/sdk` 대신 `@modelcontextprotocol/client`·`@modelcontextprotocol/server` 2.x를 쓴다.
- 패치 두 개를 1.0에 맞춰 다시 만들었다.
  - `@tanstack/ai`: 1.0도 도구가 던진 실패를 `{ error: message }`로 고정한다. 1.0의 `onAfterToolCall`은 `replaceResult`로 결과를 바꿀 수 있다. 하지만 `chat()`을 부르는 곳이 대화·Goal worker·subagent·BTW 등 여럿이라, 모두에 미들웨어를 붙이지 않고 같은 한 줄 패치를 둔다.
  - `@tanstack/openai-base`: responses 스트림은 1.0에서 `options.runId`를 쓰도록 고쳐졌다. chat completions(스트림·구조화 출력)와 responses 구조화 출력은 여전히 자기 id를 쓴다. 이 세 곳만 패치한다.
- `threadId`가 필수가 되었다. 서버의 `chat()` 호출과 화면의 `useChat`은 이미 넘기고 있었다. ACP 브리지의 `ChatClient`는 세션 id를 thread로 넘긴다. 압축의 leave-out 전략은 `CompactionContext`에 `threadId`·`addUsage`를 요구한다. 그래서 `compactEffect`가 대화의 thread id를 받는다. 이 전략은 모델을 부르지 않으므로 사용량은 보고하지 않는다. 쓰이지 않던 Promise 래퍼 `compact`는 지웠다.
- `chat({ stream: false })`는 문자열 대신 `ChatResult`(`text`, `chunks`)를 돌려준다.
- 모델 표:
  - 런타임 도구 능력 표(`model-tool-capabilities.ts`)를 1.0 메타데이터로 다시 만들었다. 1.0은 OpenAI computer 도구에 `computer`(런타임 이름)도 함께 적는다. 등록된 도구 종류만 고르므로 결과는 그대로다.
  - 1.0 이미지 모델 목록에서 DALL·E 2·3이 빠졌다. 그래서 그 직접 이미지 경로도 없어진다. `gpt-image-2.5-flare`·`gpt-image-2.5-sunburst`가 더해진다(편집 16장, 마스크 지원). 이미지 경로는 매번 자동으로 고르므로 저장된 선택은 없다.
- 영속화: 1.0 conformance는 activity store를 요구한다. 이 앱은 AG-UI activity를 내지 않으므로 store를 두지 않고 conformance에서 뺀다. 0.61이 저장한 interrupt에는 이미 binding이 있어서 1.0에서도 이어진다.
- 사용량: 1.0에서 TanStack Anthropic 어댑터의 `promptTokens`는 캐시 읽기·쓰기를 포함한다. 이 앱의 Anthropic 대화는 TanStack 어댑터가 아니라 구독 어댑터(`oauth/protocol.ts`)로 간다. 그래서 사용량 장부의 `separate` 의미는 바뀌지 않는다.
- 거절한 승인: 1.0은 모델에 `{ error: "User declined tool execution" }`을 준다(0.61은 `approved: false`). 기록은 그대로 실패 결과로 남는다.
- Goal worker 경계(owner↔worker)는 1.0 프로토콜에 맞춘다(2026-10-27 대체: Goal worker를 지웠다. "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)"). TanStack의 Durable Runs·Takeover는 sandbox 실행을 다른 호스트가 이어받는 기능이다. 그래서 owner 부작용을 한 번만 실행하는 이 경계를 대신하지 않는다.
  - 1.0 SDK는 tool call마다 스트림 출처를 담은 `metadata`를 붙인다. owner의 관찰 기록에는 이것이 없다. owner는 worker가 보낸 tool call을 id·type·이름·인자로만 대조한다. hook에는 여전히 owner 자신의 기록을 넘긴다.
  - 1.0 persistence는 `onConfig`에서 재개 상태를 함수(`Symbol.for("tanstack.ai.durableResume")`)로 돌려준다. `chat()`은 onConfig 체인 뒤에 그 함수를 부른다. 함수는 worker로 갈 수 없어서, owner가 자기 도구로 부르고 그 결과를 `resumeToolState`로 보낸다. 이 처리가 없으면 승인 뒤 재개한 Goal run이 승인을 잃는다. 이 심볼은 `@tanstack/ai`와 `@tanstack/ai-persistence` 사이의 내부 약속이다. 그래서 1.x 업그레이드 때 승인 재개 테스트로 확인한다.
- MCP: `@tanstack/ai-mcp` 1.0은 프로토콜 협상을 `auto`로 고정한다. 그래서 stdio 서버에 연결할 때마다 SDK가 짧게 사는 복제 프로세스로 `server/discover`를 먼저 묻는다. 서버 프로세스는 연결 한 번에 두 번 시작된다. 2025 프로토콜 서버는 도구 목록 한 번에 `tools/list`를 두 번 받는다(SDK 캐시 채우기). TanStack이 고른 기본값이므로 따른다. 시작이 무거운 서버가 문제가 되면 `prior`로 협상을 건너뛸 수 있다.

## 모델이 쓴 TypeScript로 도구를 묶어 부른다 (2026-10-25)

- 사용자 결정: 셸 스킬의 목적은 셸뿐 아니라 다른 작업도 코드로 자동화하는 것이다. TanStack code mode의 방식(모델이 쓴 TypeScript가 도구를 함수로 부른다)과 snippet 방식(이름 있는 코드를 저장해 다시 부른다)을 가져온다. 저장·목록·호출은 이 앱의 skills 체계로 한다. 목적에 맞춘 뾰족한 도구를 쓴다는 원칙은 그대로다. sh보다 ts가 쓰기 쉬우므로 ts를 먼저 한다.
- 실행기는 TanStack QuickJS driver 대신 직접 만든다(`code/sandbox.ts`, `code/worker.ts`). 이유는 세 가지다.
  - QuickJS는 부른 thread에서 동기로 돈다. 서버 thread에서는 바쁜 프로그램이 시간이 다할 때까지 모든 요청을 막는다. 깊은 재귀는 thread의 stack을 넘겨 Node를 죽인다. 그래서 프로그램마다 새 worker thread에서 돌리고, 끝나면 worker를 멈춘다.
  - TanStack driver의 WASM 경로(`new URL("emscripten-module.wasm", import.meta.url)`)는 실행 파일 번들에 넣을 수 없다. single-file 빌드(`@jitl/quickjs-singlefile-mjs-release-sync`)는 WASM을 JS 안에 담아서 worker 번들 하나로 끝난다.
  - Effect AI로 옮길 수 있게 실행기는 TanStack·zod에 기대지 않는다. TanStack에 닿는 곳은 도구 파일(`tools/code.ts`) 하나다.
- 엔진은 `quickjs-emscripten-core` 0.32와 single-file mjs 빌드다. TypeScript는 sucrase로 타입만 지워서 줄 번호가 그대로다. 한계는 메모리 128MB, QuickJS stack 256KB(512KB에서는 Node의 stack이 먼저 넘쳤다), console 200줄·16,000자, 반환값 JSON 64,000자다.
- 프로그램은 `console`과 받은 함수만 쓴다. 파일·네트워크·프로세스·타이머·import는 없다. 값은 JSON 텍스트로 경계를 넘는다. 실패한 호출은 도구의 메시지(`code: detail`)를 가진 Error로 던져지고, 프로그램이 잡을 수 있다.
- 시간 제한은 worker가 interrupt handler와 대기 timeout으로 지킨다. worker가 보고하지 못하면 호출 쪽이 2초 더 기다린 뒤 끊는다.
- `run_code`는 즉석 실험과 한 번짜리 묶음 작업용 도구다. 입력은 `code`와 `timeoutSeconds`(기본 60, 최대 600)다.
  - 프로그램은 그 run의 도구를 `external_<이름>`으로 부른다. 지금 모드에서 묻는 도구는 부르지 못한다. ask·auto 모드의 승인·검토 대상(`gatedToolNames`, MCP·위임 도구)과 TanStack 승인 도구가 그렇다. full 모드는 묻지 않으므로 부를 수 있다. 식별자가 될 수 없는 이름의 도구도 빠진다.
  - run 자체를 움직이는 도구(Goal·Plan·workflow, subagent, 백그라운드 작업, 위임, 보드 편집, 카드 판정, 메모리 채택)는 모델에게 남긴다. 그 표는 `programCallable`이고, 새 builtin 도구마다 결정을 요구한다.
  - 프로그램 안의 `run_skill`은 background 없이 끝까지 돈다. 프로그램은 백그라운드 작업을 기다릴 방법이 없다.
  - 중첩 호출은 미들웨어를 거치지 않는다. 그래서 승인·검토는 묻는 도구를 빼서 지킨다. 입력은 엔진처럼 도구의 Standard Schema로 검사한다. id는 `<run_code 호출 id>#n`이다. 프로그램이 끝나면 남은 호출의 signal도 멈춘다.
  - 프로그램은 모델이 직접 부를 때와 같은 도구를 부른다. 그래서 도구 결과의 비밀도 똑같이 가려진다. 메인 채팅은 `withHiddenResults`로 감싼 도구를 묶고, `run_code` 결과도 다시 가린다.
  - 결과는 `{ status: "returned", value, logs }`, `{ status: "threw", error, logs }`, `{ status: "timed_out", logs }` 중 하나다. 프로그램이 던진 것은 도구 실패가 아니라 결과다. sandbox가 돌지 못하면 `sandbox_failed`로 실패한다.
  - 메인 채팅, subagent(칸반 카드 agent·검증 포함), Goal worker(owner가 실행)에 둔다. report 세션에는 두지 않는다. Plan·Verify에는 둔다. 프로그램은 그 단계의 도구만 부르므로 단계의 경계를 넘지 않는다.

## 셸 스킬을 코드 스킬로 넓힌다 (2026-10-25)

- 사용자 결정: `save_shell_skill`을 `save_code_skill`로 바꾼다. 스킬은 ts와 sh 두 종류다. `program`은 `{ runtime: "ts", code, input? }` 또는 `{ runtime: "sh", script, network? }`다. 부르는 도구는 `run_skill` 하나다. ts 스킬은 `input`을, sh 스킬은 `args`를 받는다.
- `@tanstack/ai-code-mode-snippets` 패키지는 쓰지 않는다. 그 모델(이름 있는 코드, 입력 스키마, 목적별 단위)만 skills 체계로 가져온다. 그래서 저장·목록·승인·다른 에이전트의 읽기가 셸 스킬과 같다.
- 저장 위치는 `.agents/skills/<name>/`의 `SKILL.md`와 `scripts/run.ts` 또는 `scripts/run.sh`다.
  - 스킬 하나는 프로그램 하나다. 다른 종류로 다시 저장하면 이전 파일을 지운다. 둘 다 있으면 ts를 쓴다.
  - 같은 이름으로 저장하면 바꾼다. 스크립트가 없는 일반 skill 이름은 덮어쓰지 않는다(`not_code_skill`).
- ts 프로그램은 run_code와 같은 형식(async 함수 본문)이다. 입력 스키마는 파일 첫 줄 `// run_skill input: <JSON Schema>`에 쓴다.
  - sh의 network 줄처럼 승인 텍스트의 일부다. 그래서 스키마도 같은 sha256으로 승인된다. 모델이 code에 이 줄을 직접 쓰면 거절한다(`input_line`).
  - 스키마는 `type: "object"`만 받는다(`input_schema`). run_skill은 실행 전에 TanStack `validateJsonSchema`로 입력을 검사한다(`invalid_input`).
  - 스킬 목록은 SKILL.md description 끝의 `Input: <서명>.`(예: `{ text: string }`)으로 부르는 법을 보여 준다. 서명이 300자를 넘으면 스키마 위치만 알린다.
- 승인은 sh와 같은 표(`shell_skill_approvals`, 이름은 그대로)와 규칙을 쓴다. ask는 저장을 승인받고, auto는 검토하고, full은 기록하지 않는다.
  - ts 스킬은 auto의 일상 명령 자동 허용을 타지 않고 늘 모델 검토로 간다. 검토 지침은 ts 프로그램이 도구 호출을 하나씩 묻지 않는다는 점을 적고, 입력이 작업 밖의 파일을 지우거나 덮어쓰게 할 수 있으면 ask하게 한다.
  - 승인 카드는 코드와 입력 스키마, 그리고 프로그램이 부를 수 있는 도구의 범위를 보여 준다.
- ts 스킬은 `CodeTools.codeSkills`가 감싼 run_skill이 코드 샌드박스에서 돌린다. 프로그램이 부를 수 있는 도구는 그 run의 run_code와 같다. 시간은 sh 스킬과 같다(기본 120초, 최대 1,800초).
- v1의 한계
  - ts 스킬은 백그라운드로 넘어가지 않는다. 끝날 때까지 run_skill이 기다린다.
  - 프로그램(run_code와 ts 스킬) 안의 run_skill은 sh 스킬만 돌린다. 프로그램이 ts 스킬을 부르면 `ts_skill`로 거절한다.
- OpenAI 호환 provider는 `save_code_skill`과 `run_skill`을 `strict: false`로 보낸다. 두 입력에 열린 객체(ts 입력과 그 스키마)가 있고, `program`의 anyOf 변형에 선택 필드가 있어서다. 입력은 TanStack이 도구 스키마로 검사하므로 동작은 같다. 개발 모드에서는 run마다 도구별로 TanStack 경고가 한 번 남는다.
- `save_shell_skill`은 기록 표시용으로만 남긴다(`retiredToolEffects`, 도구 보기 제목). 이전 형식(최상위 `script`)의 호출은 받지 않는다. 이미 저장된 `scripts/run.sh` 스킬과 그 승인은 sh 스킬로 그대로 돈다.
- 작성 지침 skill은 `code-skill-writing`으로 바꾸고 ts 프로그램 작성법을 더한다. ts 프로그램은 저장 전에 run_code로 먼저 시험하게 한다.

## 구독 어댑터가 `chat()`의 promptCache를 따른다 (2026-10-25)

- 사용자 결정: 구독 어댑터(`SubscriptionTextAdapter`)의 프롬프트 캐시를 [TanStack AI 문서](https://tanstack.com/ai/latest/docs/advanced/prompt-caching#what-each-provider-gets)대로 `chat({ promptCache })`에서 받는다. "요청 구성, compact와 프롬프트 캐시"(2026-09-21)의 cache marker 규칙을 대체한다.
  - 이전에는 `promptCache`를 무시하고 system과 마지막 tool에만 1시간 marker를 고정으로 붙였다. 대화 기록은 캐시되지 않았다. 한 스레드에서 호출마다 약 113k 입력이 캐시 밖이었고, 캐시 읽기는 약 24k(system+tool)에 머물렀다.
- Anthropic은 TanStack `anthropicText`와 같은 자리에 marker를 붙인다. system 블록, 마지막 tool, 마지막 user 메시지의 마지막 블록(text·image·tool_result)이다. `'short'`는 `{ type: "ephemeral" }`, `'long'`은 `ttl: "1h"`이고, `'none'`이나 값이 없으면 붙이지 않는다. marker가 거부되면 `'none'` 요청으로 한 번 다시 보내는 규칙은 그대로다.
- ChatGPT 구독 Responses 요청은 `prompt_cache_key`(TanStack이 정한 key, 보통 threadId, 64자까지)를 보낸다. `'none'`이면 보내지 않는다.
  - TanStack `openaiText`는 짧은 retention의 key를 `api.openai.com`에만 보낸다. 같은 ChatGPT Codex 백엔드에 jcode가 세션 id를 key로 보내므로 이 백엔드는 key를 받는 것으로 본다.
  - retention 필드(`prompt_cache_retention`, `prompt_cache_options`)는 이 백엔드에서 계약이 확인되지 않아 보내지 않는다.
- 메인 채팅 turn과 subagent는 `promptCache: "long"`(1시간)을 쓴다. 사용자 답이 5분 캐시가 끝난 뒤에 오는 일이 많다. 요약·분류 같은 보조 호출은 기본값 `'short'`를 쓴다.
- usage는 TanStack 정의를 따른다. Anthropic `promptTokens`는 캐시 밖 입력, 캐시 읽기, 캐시 쓰기의 합이다. 캐시 쓰기는 `promptTokensDetails.cacheWriteTokens`로 보고한다.
  - 대화가 캐시되면 Anthropic의 `input_tokens`가 거의 0이 된다. 그래서 context 사용량과 compact 판단은 전체 입력을 봐야 한다.
  - API usage 장부의 Anthropic 행은 계속 캐시 밖 입력만 저장한다(`cache_mode = 'separate'`). 기존 행과 뜻이 같다.
- OpenAI 호환 provider는 그대로 둔다. TanStack 호환 어댑터도 캐시 필드를 보내지 않는다.

## `wait_subagents`를 없애고 자식이 끝난 것은 완료 알림으로 받는다 (2026-10-25)

- 사용자 결정: `wait_subagents`는 없앤다. 자식이 끝났다는 것은 완료 알림이 부모에게 알린다. 부모 run이 진행 중이면 다음 모델 호출 전에, 쉬고 있으면 자동 후속 턴으로 알린다. 보고서는 지금처럼 `get_subagent_reports`로 따로 읽는다. 상태 확인은 `get_subagent_reports`의 `running`과 겹쳤고, 이 도구에만 있던 기능은 run 안에서 최대 2분 기다리는 것뿐이었다. 앱 DB 기록으로 10-11 이후 호출은 1번이었다.
- run 안에서 기다리는 방법은 두지 않는다. 자식 보고서만 남았으면 부모는 답을 끝내고, 완료 알림이 연 후속 턴에서 이어 간다. 위임 안내(`subagentInstructions`)에 그렇게 적는다.
- `get_subagent_reports`가 끝나지 않은 attempt를 돌려줄 때는 `nextAction`을 붙인다. 내용은 "완료 알림으로 보고된다, 다시 물어도 기다리지 않는다"이다. 같은 `running`을 계속 묻는 호출은 반복 감지(2026-10-24)에 그대로 걸린다. 반복 감지에서 대기 도구로 빼는 것은 `get_background_result` 하나만 남는다.
- 옛 이름은 기록된 호출을 판정하는 자리에만 남는다(`effects.ts`의 `retiredToolEffects`, 읽기 도구).
- "서브에이전트 실행 중 메인 작업 지속 (2026-10-04)"의 `wait_subagents` 기본 `timeoutMs` 결정은 이것으로 대체한다.

## 자동 후속 run은 시작 이유를 요청 안의 user 턴으로 보낸다 (2026-10-30)

- 문제: 자동 후속 run(완료 알림, workflow 이어가기, kanban follow-up)은 새 user 턴 없이 시작한다. 그래서 대화가 직전 답(assistant)으로 끝난다. Anthropic은 assistant로 끝나는 요청을 prefill로 보고 400으로 거절한다. 백그라운드 작업이 끝난 뒤 이어가기 run 2건이 이렇게 실패했다.
- 결정: 시작 이유(후속 안내 문구)를 system prompt에 넣지 않는다. 그 run이 시작한 메시지 바로 뒤에 `<system-reminder>`로 감싼 user 턴으로 넣는다. Claude Code는 `<task-notification>`을 user role로 보내고, pi는 알림을 `custom` 메시지로 두고 모델에는 user로 보낸다. 이 앱도 같은 방식을 따른다.
  - 이 턴은 모델에 보내는 요청에만 있다(`followupTurnHook`, run hook의 `request`). 대화 기록, 화면, 기억 노드에는 남지 않는다. "내부 후속 실행은 합성 user 턴을 만들지 않는다"는 원칙을 그대로 지킨다.
  - run의 모든 단계에서 같은 자리에 넣는다. compaction이 그 메시지를 잘랐으면 history 끝에 넣는다.
  - system prompt가 run마다 바뀌지 않으므로 prompt cache도 덜 깨진다.
- 안전망: Anthropic 요청 body가 그래도 assistant로 끝나면 user `Continue.` 턴을 붙인다. jcode(issue #600)와 같은 방식이다. 이 경우는 위 경로에서 빠진 실수라서 `subscription request ended on an assistant message` 경고 로그를 남긴다.
- 버린 안: Claude Agent SDK로 Claude Code를 하네스째 실행하는 t3code 방식. Claude Code 흉내(헤더, `cc_version`)는 사라지지만 루프, 대화 기록, 도구, 승인이 Claude Code 안으로 넘어간다. 앱이 가진 작업으로 깨울 때는 결국 SDK 세션에 user 메시지를 넣어야 해서 이 문제도 남는다. 이 방식이 필요해지면 기존 외부 ACP 에이전트 경로(`claude-code-acp`)로 둔다.

## Goal도 owner 프로세스에서 돌고 도구를 병렬로 실행한다 (2026-10-26)

- 사용자 결정: 한 모델 턴의 도구 호출은 사용성을 기준으로 병렬로 실행한다. Goal 실행도 일반 채팅과 같다. 읽기는 서로 기다리지 않는다. 쓰기 중 일부만 성공해도 각 결과를 그대로 기록한다.
- 사용자 결정: 복구 단위는 도구 하나가 아니라 Goal의 작업 단위(bound run)다. 도구마다 복구하는 정밀도는 포기한다.
- 계기: TanStack 1.0(2026-10-24)은 도구를 기본으로 병렬 실행한다(`toolExecution: 'parallel'`). Goal worker는 owner 호출마다 순번(`operationId`)을 매기고, owner 장부는 한 run 안에서 순번이 커지는 순서로만 받는다. 먼저 끝난 도구의 hook이 큰 순번으로 먼저 도착하면 형제 도구의 작은 순번이 `non_monotonic`으로 거절되고 run이 실패했다(2026-10-26, run `run-1792992578848-w328qq`). 당장은 worker가 owner 호출을 한 번에 하나씩 보내게 했다. 도구는 병렬로 돌지만 owner 호출은 줄을 선다.
- 순번의 목적은 중복 실행 방지였다([dev-goal-owner-execution-contract.md](dev-goal-owner-execution-contract.md), "Owner RPC fingerprint의 bounded evidence와 해시 비교 (2026-10-11)"). 다시 보낸 호출에는 저장된 결과로 답하고, 끊긴 run의 부작용이 모르게 반복되지 않게 한다. 이 목적에 run 전체의 순서는 필요 없다. 도구 호출마다의 기록과 run 단위 확인으로 충분하다.
- Goal worker와 owner RPC를 없앤다. Goal loop는 일반 채팅처럼 owner 프로세스에서 돈다.
  - worker가 지키던 것은 Goal별 코드 고정(worker 세대, native artifact), DB를 만지지 않는 loop, 모든 모델 chunk·hook·도구의 장부 기록이다.
  - 코드 고정은 Effect AI 전환 계획에서 이미 버렸다. 업그레이드는 재시작이고, 재시작하면 진행 중 run은 실패로 끝나므로 고정할 실행이 남지 않는다.
  - 모델 chunk와 middleware는 부작용이 아니다. 로컬 DB 장부 3,558행 중 middleware가 1,841행, modelNext가 1,703행이었고, 도구 관련 행(toolAuthorize·tool)은 8행이었다.
  - loop의 프로세스 격리도 잃는다. 격리가 필요한 것은 코드·셸 실행 같은 도구이고, 이들은 이미 따로 돈다(`code/sandbox.ts`, 셸 스킬).
- 도구 장부만 남긴다. owner가 도구 호출마다 실행 전에 예약하고, 끝나면 결과를 적는다.
  - 테이블은 `owner_rpc_operations`를 그대로 쓴다. 번호는 owner가 run 안에서 매기고, 순서 검사에는 쓰지 않는다. 그래서 `uncertainRuns`, 입장 검사(`run-bindings.ts`), 완료 근거(`completion-evidence.ts`)의 SQL이 새 행에서도 같은 뜻으로 돈다.
  - 장부는 Goal bound run에만 둔다. 지금과 같은 범위다.
  - run 안에서는 결과를 모르는 쓰기가 다른 쓰기를 막지 않는다. 모델은 실패 결과를 보고 판단한다. run이 끝났을 때 결과를 모르는 쓰기가 남아 있으면, 지금처럼 다음 run 입장에서 사용자 확인을 받는다("승인된 Plan의 서버 자동 진행 (2026-10-02)"의 2026-10-14 수정).
  - 끊긴 run은 지금처럼 재생하지 않는다. 자동 이어가기 조건(`endedWithKnownEffectsSql`, 2026-10-13)도 그대로다.
- 동시 실행
  - 읽기 도구끼리는 admission의 tool gate 말고는 서로 기다리지 않는다.
  - 쓰기 호출과 앞뒤 호출의 순서는 Goal과 일반 채팅이 같은 규칙을 쓴다. 규칙은 아직 정하지 않았다([effect-ai-migration.md](effect-ai-migration.md) "열린 항목"). (2026-10-27 정함: 아래 "도구 호출 사이에 순서를 두지 않는다 (2026-10-27)")
  - 지금 상태: TanStack 1.0으로 올린 뒤(2026-10-24) 한 step의 호출은 순서 없이 동시에 돈다. `chat()`에 `toolExecution`을 넘기지 않아 기본값 `'parallel'`이다. 그래서 "도구 성능 (2026-09-15)"의 "쓰기 뒤의 읽기는 그 쓰기가 끝난 뒤에" 규칙은 지켜지지 않는다.
  - owner가 읽기를 미리 실행하던 `parallelReads`는 지운다. TanStack이 도구를 순서대로 실행하던 때의 우회다. 순서 규칙은 loop의 도구 실행이 맡는다.
- read recovery(2026-10-11)의 새 receipt는 만들지 않는다. 로컬 DB에서 쓰인 적이 없다. 0.0.17 릴리즈에 들어 있으므로 이미 있는 receipt는 계속 인정한다.
- 옛 Goal 세션도 새 코드에서 이어서 run을 시작한다. worker 세대·native artifact·dispatch와 옛 장부 행은 지우지 않고 읽기만 한다. 완료 근거는 worker 세대가 있는 Goal의 새 run도 받는다. 지금은 dispatch 세대가 없는 run을 거절한다. (2026-10-27 바꿨다: 아래 "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)")
- 실행 계획은 [effect-ai-migration.md](effect-ai-migration.md)의 "5. Goal 실행"이다. 전환 안에서 한다(아래 "TanStack AI를 Effect AI로 전환한다 (2026-10-26)"). 구현 커밋에서 Goal worker를 전제로 한 결정들에 대체 표시를 단다. 대상 목록은 같은 문서에 있다. (2026-10-27 달았다.)

## TanStack AI를 Effect AI로 전환한다 (2026-10-26)

- 사용자 결정: TanStack AI 패키지 9개와 pnpm patch 2개를 모두 빼고, 모델 호출·도구·agent loop·채팅 전송을 Effect AI(`effect/ai`)와 직접 만든 코드로 옮긴다. 2026-10-26에 시작한다. 계획은 [effect-ai-migration.md](effect-ai-migration.md)다.
- 점진적 전환은 하지 않는다. TanStack과 Effect를 잇는 bridge를 두지 않고, 새 모듈을 모두 만든 뒤 한 릴리즈에서 한 번에 바꾼다. 새 모듈은 계획의 7단계 전까지 앱에 연결하지 않는다. (2026-10-27 Goal만 예외: 아래 "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)")
- provider 패키지는 `@effect/ai-openai-compat` 하나만 쓴다. 구독 Anthropic·ChatGPT, external ACP, scripted provider는 `LanguageModel.make`로 직접 만든다. `@effect/ai-anthropic`은 구독 요청의 `display: "summarized"`와 `block_binding`을 표현하지 못한다.
- DB의 테이블·열은 바꾸지 않는다. JSON 열 안의 TanStack 메타데이터는 migration 하나로 지우고, 쓰는 값만 우리 필드로 옮긴다. 조건은 기존 채팅이 지금처럼 열리고 이어서 대화할 수 있는 것이다.
- API payload는 새 client에 맞춰 바꾼다. chunk는 AG-UI 1.0 표준 모양으로만 쓴다. client는 `useChat` 대신 `@effect/atom-react`로 만든 hook을 쓴다.
- 도구는 Effect의 자동 해석 대신 앱이 stream을 읽으며 실행한다(계획의 "도구 실행 방식"). 자동 해석은 등록되지 않은 이름 하나로 호출 전체가 실패하고, 승인 판정이 boolean뿐이며, 응답이 끊기면 실행 중인 핸들러를 끊는다.
- TanStack을 전제로 한 결정들은 해당 단계를 구현할 때 대체 표시를 단다. 대상 목록은 계획에 있다.

## 채팅 저장 행에서 TanStack 메타데이터를 지운다 (2026-10-26)

- 위 "TanStack AI를 Effect AI로 전환한다 (2026-10-26)"의 migration이 행을 어떻게 바꾸는지다. 새 모양의 Schema는 `packages/memory-agent/src/chat-store/schema.ts`, migration은 `tanstack-migration.ts`다. migration은 전환 커밋(계획의 7단계)에서 등록한다. 지금 코드는 `metadata.tanstack.model`을 읽기 때문이다.
- 메시지는 `metadata.tanstack`의 `model`, `source`, `finishReason`, `stopReason`을 메시지 필드로 옮긴다. `createdAt`은 메시지에 없을 때만 옮긴다.
  - 넷 다 지금 요청을 만들 때 읽는 값이다. handoff는 이전 model을 찾고, replay는 다른 source의 메시지를 text로 보내며 실패·취소된 turn을 뺀다. 변환 규칙은 그대로 둔다. 이어서 대화할 때 provider 요청이 지금과 같아야 하기 때문이다.
  - 나머지(`responseId`, `run`, `index`, `toolCallMetadata`, `runId`, `threadId`)와 tool call의 metadata는 읽는 곳이 없어서 지운다. 비게 된 `metadata`도 지운다.
- `chat_runs.usage`는 AG-UI 1.0 `TokenUsage` 하나(평평한 `inputTokens`, `outputTokens`, `totalTokens`, `cachedInputTokens`, `cacheWriteInputTokens`, `reasoningTokens`)로 저장한다. stream의 `RUN_FINISHED`가 싣는 모양이다. 캐시 값과 reasoning은 합계의 일부이고, 더하는 값이 아니다.
  - 456191fe("구독 어댑터가 `chat()`의 promptCache를 따른다 (2026-10-25)") 전의 Anthropic 구독 run은 입력에 캐시가 빠져 있다. migration이 캐시 읽기·쓰기를 더한다.
  - 가르는 기준은 시각이 아니라 `promptTokensDetails.cacheWriteTokens` 키다. 그 커밋부터 Anthropic run은 이 키를 늘 채운다. 0.0.17까지의 릴리즈에는 이 커밋이 없으므로, 릴리즈 사용자의 행은 커밋 시각 뒤에도 옛 뜻이다.
- interrupt payload는 TanStack의 재개 binding(`tanstack:interruptBinding`)을 지운다. 재개 검증에 쓰던 도구 이름, tool call id, 인자는 payload의 앱 필드에 있다.
  - permission review의 요청은 TanStack이 `tanstack:interruptPayload`에 두고 있었다. `metadata.payload`로 옮긴다. 이 값에는 `askedBy`가 있다. 0단계 golden은 TanStack 키를 통째로 빼고 비교해서 이 값까지 빠지고 있었다.
- history group은 다시 만들지 않는다. 메시지마다 같은 변환으로 고치고, thread마다 migration 전의 `ready`로 되돌린다. group은 thread의 메시지를 나눠 담은 것이라 둘이 계속 맞는다.
- model handoff의 anchor는 메시지 전체의 해시라 migration이 바꾼다. migration 전 메시지에서 경계를 찾고, migration 뒤의 같은 메시지로 anchor를 다시 계산한다. legacy anchor는 실행 중 upgrade와 같은 규칙으로 v2가 된다. 이미 맞지 않던 anchor는 그대로 둔다. 다른 `chat_metadata` namespace는 메시지 순번과 글자를 저장하므로 바꾸지 않는다.
- Goal의 옛 chunk(`workflow_run_events`)는 바꾸지 않는다. 계획의 "DB 저장 형식과 migration"대로다.
- 확인: golden 시나리오마다 DB에서 migration을 돌린 행이 변환 결과와 같고 handoff가 replay된다. 로컬 DB 사본은 `tools/chat-store-check`로 확인했다. 모든 행이 새 Schema로 decode되고, 정의 밖 key도 없다. 메시지 내용과 anchor도 원본과 같다. 결과는 계획의 1단계 "결과"에 있다.
- 등록(2026-10-27): 시작 migration의 마지막 단계(`tanStackRowsMigration`, `packages/memory-agent/src/db/migrations.ts`)에서 돈다. 행이 JSON이라 SQL만으로는 바꿀 수 없다. 그래서 이 단계의 SQL은 주석뿐이고, 시작 코드(`db/database.ts`)가 같은 transaction 안에서 `migrateTanStackRows`를 부른다. SQL 단계만 실행하는 fixture에는 옮길 TanStack 행이 없다.
  - `btw_threads.messages`도 같은 변환으로 옮긴다. BTW도 `RunStore`로 저장한다.
  - 변환해도 값이 같은 행은 쓰지 않는다. 저장된 글자가 아니라 읽은 값끼리 비교하므로, 들여쓰기만 다른 행도 그대로 둔다.
  - handoff 상태와 fingerprint는 `agent/handoff-state.ts`로 옮겼다. 시작 migration과 native search worker가 loop 전체를 읽지 않게 하기 위해서다. model handoff는 이제 메시지의 `model` 필드만 읽는다.
  - `aa056aa2`부터 이 등록 전까지는 새 loop가 thread를 저장할 때 옛 메시지의 `metadata.tanstack`을 버렸다. `StoredMessage` decode가 모르는 key를 빼기 때문이다. 로컬 DB에는 그 사이에 저장한 thread가 없었다. 릴리즈에는 해당하지 않는다.
  - 로컬 DB 사본에서 migration은 14초 걸렸다. 다시 돌리면 바뀌는 행이 없다.

## Effect AI 모델은 TanStack adapter와 같은 요청을 보낸다 (2026-10-26)

- 위 "TanStack AI를 Effect AI로 전환한다 (2026-10-26)"의 provider 단계다. 구독, OpenAI 호환, external ACP, scripted 모델을 `LanguageModel.make`로 만들었다. 파일과 검사 결과는 계획의 2단계 "결과"에 있다.
- 기준은 이어서 대화할 때 provider가 받는 요청이 TanStack 때와 같은 것이다. prompt cache와 reasoning 서명이 그대로 이어져야 하기 때문이다. golden과 로컬 DB 사본의 모든 thread에서 같다.
- 모델은 저장된 대화를 `Prompt`로 받고, history replay는 각 provider가 자기 규칙으로 적용한다. 같은 대화도 보내는 모델에 따라 다르게 다듬기 때문이다. 구독 provider는 다른 모델의 turn도 자기 것으로 읽고, OpenAI 호환 provider는 다른 모델의 turn을 text로 바꾸고 tool call id를 다시 붙인다.
- OpenAI encrypted reasoning은 바로 앞 요약 block의 서명으로 싣는다. TanStack이 그렇게 저장했다. 따로 빈 block으로 두면 저장할 때 thinking이 하나 더 생긴다.
- 앱이 정한 실패(구독 stream 실패, OpenAI 호환 요청 거절, external 턴 실패)는 `AiError`의 `UnknownError` metadata에 typed 값으로 싣는다. 화면 code와 로그는 이 값에서 만든다. provider가 쓴 오류 문구와 URL은 화면에 그대로 보이지 않는다.
- 취소는 fiber interrupt다. 모델은 `AbortSignal`을 받지 않는다.
- OpenAI 호환 provider는 모든 도구를 작성한 schema 그대로 `strict: false`로 보낸다. TanStack 때와 다른 점은 strict와 맞지 않는 schema에서 지원하지 않는 `format`을 더는 지우지 않는 것 하나다. 앱이 이미 strict를 끄고 원래 schema로 되돌리고 있었다.
- provider tool 18개는 `Tool.providerDefined`로 만들고, 구독 요청에는 TanStack처럼 이름과 설명만 있는 function tool로 보낸다. 모델 표와 모델별 provider tool 표는 앱이 가진다.

## Effect AI 도구는 loop가 decode·게이트·실행을 나눠 부른다 (2026-10-27)

- 위 "TanStack AI를 Effect AI로 전환한다 (2026-10-26)"의 tool 단계다. 파일과 TanStack과 달라진 점은 계획의 3단계 "결과"에 있다.
- 도구 단위는 `RunTool`(모델에 알리는 `Tool`, lazy 여부, 인자를 decode해 호출을 만드는 `prepare`)이다. `Toolkit.handle`과 `Toolkit.toLayer`는 쓰지 않는다. loop는 decode 뒤 게이트를 거쳐 실행하므로 두 단계를 나눠야 한다.
- MCP는 `@tanstack/ai-mcp` 대신 SDK `Client`로 붙는다. TanStack 도구와 Effect AI 도구가 같은 연결을 쓴다. (2026-10-27 TanStack 도구를 지웠다. 아래 "TanStack 패키지를 지운다 (2026-10-27)")
  - client는 elicitation·sampling capability를 알리지 않는다. 서버가 그래도 입력을 요청하면 도구 실패다. TanStack은 이를 `mcp_input` interrupt로 바꿨지만 앱은 그 interrupt를 다루지 않았다.
  - 2025 프로토콜 서버의 도구 목록은 `tools/list` 한 번이다. "TanStack 패키지를 1.0으로 올림 (2026-10-24)"의 "`tools/list`를 두 번 받는다"를 대체한다. 프로토콜 협상은 TanStack처럼 `auto`다.
  - 페이지 상한은 SDK 기본값 64다(TanStack 100). 2026 프로토콜의 `tools/list_changed`는 구독하지 않고 run마다 목록을 다시 읽는다.
- provider tool 요청은 TanStack factory 인자 배열 대신 `{ id, config }`다. 설정은 `providers/provider-tools.ts`의 표가 검사하고, 등록되지 않은 id는 `invalid_request`로 거절한다.
- `RunTool`의 결과와 실패 상세는 `withHiddenRunResults`(2026-10-27부터 `withHiddenResults`)가 가린다. 가리기가 실패하면 원문 대신 `redaction_failed` 실패를 돌려준다. TanStack 경로는 `{error: message}`였다.
- 브라우저가 import하는 `tools/definitions.ts`에는 Effect Schema spec만 둔다. 런타임 import 그래프에 secrets·permissions·`effect/ai`가 없다.

## 도구 호출 사이에 순서를 두지 않는다 (2026-10-27)

- 사용자 결정: 한 모델 턴의 도구 호출은 서로 독립이라고 보고 모두 동시에 돌린다. 쓰기를 장벽으로 두지 않고, 자원 키로 줄 세우지도 않는다. 순서가 필요하면 모델이 다음 턴으로 나눈다. 위 "Goal도 owner 프로세스에서 돌고 도구를 병렬로 실행한다 (2026-10-26)"가 미뤄 둔 규칙이고, 일반 채팅과 Goal에 같다.
- "도구 성능 (2026-09-15)"의 "읽기 전용이 아닌 호출 뒤의 읽기는 앞 호출이 끝난 뒤에" 규칙을 대체한다. TanStack 1.0으로 올린 뒤(2026-10-24) 이미 지켜지지 않던 규칙이다. 지금 동작을 규칙으로 정한 것이다.
- 순서와 무관한 규칙은 그대로 지킨다.
  - 읽기 호출은 받는 즉시 시작한다.
  - 쓰기 호출은 그 step의 응답이 완전한 finish(`stop`, `tool-calls`, `pause`)로 끝난 뒤에 시작한다. 끊긴 응답의 쓰기는 실행하지 않는다.
  - 실행 중인 호출은 응답 사정으로 끊지 않는다.
  - 모델에 돌려주는 결과는 끝난 순서가 아니라 호출 순서로 놓는다.
- 승인 대기는 그 호출만 기다린다. 다른 호출은 승인을 기다리지 않고 실행해 결과를 기록한다. 재개 run으로 넘어가는 것은 승인 대기 호출뿐이고, 재개 run은 결과가 없는 호출만 실행한다. "권한 모드 (2026-09-14)"의 "묶음 전체를 한 번에 묻는다(TanStack 재개 단위)" 중 실행 부분을 대체한다. 승인 요청은 지금처럼 한 interrupt 묶음으로 묻는다.
- 모델에는 한 턴의 호출이 동시에 돈다고 시스템 프롬프트에서 한 번 알린다. 여러 도구에 걸친 원칙이라 도구 설명이 아니라 시스템 프롬프트에 둔다("시스템 프롬프트와 도구 설명은 규칙을 한 곳에만 둔다 (2026-10-24)").
- 같은 파일을 한 턴에 두 번 쓰면 쓰기 도구의 기대 sha256 검사가 하나를 실패시킨다("잘못된 성공 거르기 (2026-10-14)"). 셸·코드 실행·MCP에는 이런 검사가 없다. 받아들이는 위험이다.
- 실행 계획은 [effect-ai-migration.md](effect-ai-migration.md)의 "도구 실행 방식"과 4단계다.

## AgentChat은 ChatLoop 스위치로 새 loop를 고른다 (2026-10-27)

- 위 "TanStack AI를 Effect AI로 전환한다 (2026-10-26)"의 4단계다. 파일과 TanStack과 달라진 점은 계획의 4단계 "결과"에 있다.
- `ChatLoop`(`"tanstack"` | `"effect-ai"`)를 `MemoryAgentLayerOptions.chatLoop`로 고른다. 기본값은 `"tanstack"`이다. 스위치는 6단계 client 전까지 테스트와 개발 확인용이다. 새 loop의 interrupt에는 TanStack binding이 없어서 지금 페이지는 승인을 풀지 못한다. 7단계에서 스위치와 TanStack 경로를 함께 지운다. (2026-10-27 대체: 아래 "채팅 진입점을 모두 채팅 API와 새 loop로 옮기고 `/api/chat`을 지운다 (2026-10-27)". 스위치를 지웠고 모든 run이 새 loop로 돈다.)
- Goal worker run, 구현 Goal run, bound run, 이미지 provider 도구를 쓰는 run은 스위치와 관계없이 지금 경로로 돈다. 앞의 셋은 5단계에서 옮긴다. (2026-10-27 대체: 아래 "Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)". Goal run은 스위치와 관계없이 새 loop로 돈다.)
- 새 loop의 대화는 저장된 thread에 아직 저장되지 않은 사용자 메시지(id로 비교)를 더한 것이다. 페이지가 보낸 assistant·tool 메시지는 쓰지 않는다. 서버가 쓴 답과 도구 결과는 서버 저장본이 맞기 때문이다. 페이지에 편집과 재생성이 없으므로 잘라 낼 지점은 두지 않는다.
- 취소는 실행만 끊는다. run이 어떻게 끝났는지는 loop가 정하고, 그 마지막 이벤트까지 페이지에 보낸다.

## Goal run은 스위치와 관계없이 새 loop로 돌고, Goal worker를 지운다 (2026-10-27)

- 위 "TanStack AI를 Effect AI로 전환한다 (2026-10-26)"의 5단계다. 파일과 golden 차이는 계획의 5단계 "결과"에 있다.
- 사용자 결정: "새 모듈은 7단계 전까지 앱에 연결하지 않는다"를 Goal에 대해 거둬들인다. Goal run(새 Goal 턴, bound run, 승인 뒤 재개)은 `ChatLoop`와 관계없이 새 loop로 돈다. 위 "AgentChat은 ChatLoop 스위치로 새 loop를 고른다 (2026-10-27)"에서 지금 경로로 남겼던 Goal worker run, 구현 Goal run, bound run이 모두 새 loop로 간다.
  - 대가: 지금 페이지는 새 loop의 interrupt를 풀지 못한다. 그래서 페이지에서 Goal run을 승인하는 흐름은 6단계 client부터 된다. 사용자가 받아들였다.
  - 이미지 provider 도구를 쓰는 Goal run은 409 `goal_image_tool_unavailable`로 시작하지 않는다. 새 loop에는 provider 이미지 도구가 아직 없고, Goal의 도구 장부는 새 loop에만 있다.
- 그래서 Goal worker를 7단계까지 남길 이유가 없다. 5단계에서 지운다: Goal worker와 owner RPC, native Goal 구현, read recovery operator API, `ExecutionAdmission`의 `worker` gate와 `CONTEXT_AGENT_WORKER_*` 설정, "옛 Goal 처리"의 packaging·build. 옛 기록(worker 세대, native artifact, dispatch, 옛 장부 행, read recovery receipt)은 지우지 않고 읽기만 한다.
- 도구 장부는 위 "Goal도 owner 프로세스에서 돌고 도구를 병렬로 실행한다 (2026-10-26)"대로다.
  - 호출마다 실행 전에 run의 다음 번호로 `pending`을 예약한다. 번호는 한 SQL 문장 안에서 정하므로 동시에 예약해도 겹치지 않는다. 예약하지 못한 호출은 실행하지 않는다.
  - 읽기 도구는 실패하거나 취소돼도 `succeeded`다. worker의 판정("Configurable dev and Goal settlement boundaries (2026-10-10)")과 같다.
  - 사용자 결정: 쓰기 도구가 아무것도 바꾸기 전에 거절한 실패도 `succeeded`(`output: "refused"`)다. 바뀐 것이 없다고 확실한 실패까지 `uncertain`으로 두면, 모델이 바로 고칠 수 있는 거절 하나로 Goal이 사용자 확인을 기다리게 된다.
    - 거절로 보는 실패: 한 번의 commit으로 바꾸는 파일 도구(`write_file`, `edit_file`, `delete_file`, `write_outside_file`, `delete_outside_file`)가 파일 입출력 실패(`TextFileIoFailed`)도 defect도 없이 실패한 경우다. 경로 거절, 기대 sha256 불일치, edit의 `no_match`·`ambiguous_match`가 여기 든다. 표시는 도구가 단다(`ToolFailed.refused`).
    - 셸·코드 실행·스킬 저장처럼 여러 단계를 거치는 쓰기는 표시하지 않는다.
  - 그 밖의 쓰기 실패와 취소는 `uncertain`이다. 결과를 적지 못한 행은 `pending`으로 남는다. 어느 쪽이든 다음 run 입장에서 사용자 확인을 받는다.
- provider 요청 전 transport 실패의 재시도("Provider 요청 전 transport 실패의 durable 재시도 경계 (2026-10-13)")는 새 loop에서 모델을 감싸 한다. 조건은 같다: `RequestNotSent`이고 모델 part가 하나도 오지 않았다.
- 완료 근거는 dispatch 세대(`workflow_worker_dispatches`)를 더 요구하지 않는다. "Configurable dev and Goal settlement boundaries (2026-10-10)"의 "dispatch identity" 검사를 대체한다. binding·revision, durable 실행 완료, 장부의 미해결 쓰기 검사는 그대로다.
- 아직 도는 run이 적은 criterion mapping은 Goal 종류와 관계없이 제안으로 보관하고(`completionRequest`), run이 끝난 뒤 `finishRun`에서 장부까지 다시 검사해 완료 근거로 적는다. 전에는 worker 세대나 native 등록이 있는 Goal만 이렇게 했다. 새 loop는 기록하는 호출 자신을 실행이 끝날 때까지 장부에 `pending`으로 두므로, 바로 검사하면 모든 mapping이 거절된다. "Configurable dev and Goal settlement boundaries (2026-10-10)"의 "proposals, not completion snapshots" 규칙을 모든 Goal에 넓힌 것이다.

## 채팅 run과 join을 Effect HttpApi로 연다 (2026-10-27)

- 위 "TanStack AI를 Effect AI로 전환한다 (2026-10-26)"의 6단계 앞부분이다. 6단계 client가 쓸 endpoint를 먼저 만든다. 계획은 [effect-ai-migration.md](effect-ai-migration.md)의 6단계 "서버 endpoint"다.
- 사용자 결정: 채팅 endpoint를 React Router route가 아니라 Effect `HttpApi`로 선언한다. 이 앱에서 React Router가 맡는 일이 적다. 범위는 채팅 run과 join 두 endpoint와 그 SSE다. 다른 API는 지금 route에 남는다.
- 계약은 `memory-agent/chat-api`의 `ChatApi`(group `chat`)다. browser에서도 import한다. 서버에서 정의한 atom은 client가 쓸 수 없으므로, client와 나누는 것은 이 계약이다.
  - `run`: `POST /api/sessions/:session/runs`. payload는 AG-UI `RunAgentInput` 중 쓰는 필드다: `runId`, `parentRunId`, 사용자 메시지, `resume`, `forwardedProps`의 `queuedNext`·`imageIntent`. 응답은 run 로그를 따라가는 SSE다. (2026-11-02: `queuedNext`는 "대기 메시지도 서버가 보낸다"에서 지웠다.)
  - `join`: `GET /api/sessions/:session/runs/:run/events?after=<offset>`. 같은 SSE를 그 offset 뒤부터 준다.
  - SSE 이벤트의 `id`는 run 로그 offset이다. client는 받은 마지막 `id`를 `after`로 보내 다시 붙는다.
  - 거절은 `/api/chat`과 같은 `{ error, ...details }` JSON과 status다. status마다 code 목록을 Schema로 선언해 client가 타입으로 받는다.
  - 다른 사이트의 `run`은 `SameSite` middleware가 403(`cross_site_request`, `invalid_origin`)으로 막는다. 검사 함수는 page route의 `rejectCrossSite`와 같다. `join`은 읽기라 걸지 않는다.
- `AgentChat.start`가 거절을 응답 대신 값(`ChatStart`)으로 돌려준다. `/api/chat`(`AgentChat.handle`)은 그 값을 전과 같은 응답으로 바꾼다. 페이지가 받는 응답은 바뀌지 않는다. (2026-10-27 대체: 아래 "채팅 진입점을 모두 채팅 API와 새 loop로 옮기고 `/api/chat`을 지운다 (2026-10-27)". `/api/chat`과 `handle`·`hydrate`를 지웠다.)
- API run은 `ChatLoop`와 관계없이 새 loop로 돈다.
  - core가 run 이벤트를 로그에 채운다. 채우는 fiber는 AgentChat 서비스 scope에 fork하고, 응답은 로그를 읽기만 한다. 그래서 client가 끊어도 run은 멈추지 않는다. 끝 이벤트 없이 실패하면 `RUN_ERROR`를 적고 로그를 닫는다. TanStack `toServerSentEventsResponse`의 durability 동작과 같다.
  - 로그는 Goal run이면 sqlite(`streamDurability`), 아니면 memory다. `join`은 `hydrate`와 같은 검사(`followRun`)를 거친다.
  - 외부 에이전트 세션은 409 `external_agent_unsupported`로 받지 않는다. 외부 에이전트 경로는 TanStack 응답을 그대로 돌려주기 때문이다.
  - 이미지 provider 도구를 쓰는 run은 409 `image_tool_unavailable`로 받지 않는다. 새 loop에 그 도구가 아직 없다.
- 앱 연결: React Router resource route 두 개가 요청을 `HttpRouter.toWebHandler`로 만든 handler에 넘긴다. handler는 첫 요청 때 agent runtime의 context로 만든다. server가 runtime을 설정하기 전에 module이 load되기 때문이다. server에 직접 붙일지는 7단계에서 정한다. (2026-10-27: 직접 붙이지 않고 route가 넘기는 방식을 둔다. 아래 "채팅 진입점을 모두 채팅 API와 새 loop로 옮기고 `/api/chat`을 지운다 (2026-10-27)".)
- 미룬 것:
  - SSE keepalive. 연결이 loopback이고 지금 run SSE에도 없다. Effect의 AG-UI PR(#9842)이 들어오면 다시 본다.
  - BTW endpoint, 처음 화면용 snapshot·history endpoint
  - web handler의 `dispose`를 `disposeAgent`에 잇기. handler가 가진 자원은 router뿐이고, run fiber는 agent runtime의 scope에 있다.

## 채팅 client는 memory-agent의 atom이고, 처음 화면은 snapshot endpoint로 읽는다 (2026-10-27)

- 위 "TanStack AI를 Effect AI로 전환한다 (2026-10-26)"의 6단계다. 파일과 확인은 [effect-ai-migration.md](effect-ai-migration.md)의 6단계 "진행"에 있다.
- `ChatApi`에 `snapshot`(`GET /api/sessions/:session/messages?limit=&before=`)을 더한다. 메시지 한 페이지, 더 오래된 페이지의 `before`, 진행 중 run, 승인 대기를 준다. 메시지와 part는 페이지가 보여 주는 모양(text, thinking, image, tool-call, tool-result)의 Schema이고, 보여 주지 않는 part(subagent 카드 등)는 뺀다. 지금은 `hydrate`(`reconstructChat`)의 응답을 decode하고, 7단계에서 TanStack 없이 만든다.
- 채팅 client의 규칙(reducer와 세션 atom)은 앱이 아니라 memory-agent(`memory-agent/chat-view`, `memory-agent/chat-session`)에 둔다. 서버에서 정의한 atom을 페이지가 쓰는 것이 아니라, 같은 module을 페이지의 registry에서 만든다. ACP bridge도 같은 client를 쓰기 때문이다. 앱의 hook(`useAgentChat`)은 `@effect/atom-react`로 읽기만 한다.
- 화면 메시지는 run 뒤 `snapshot`과 같은 모양이다. 한 model step이 assistant 메시지 하나이고, 결과가 온 호출은 `complete`다. 처음부터 다시 붙은 stream은 메시지를 비우고 다시 쓴다.
- run이 끝나면 최신 페이지를 다시 읽는다. run 이벤트에 없는 것(run이 받아들인 대기 메시지, 저장된 결과 상태)은 저장본이 맞기 때문이다.
- TanStack client의 interrupt 오류 코드 5종 검사는 옮기지 않는다. 같은 경우를 서버가 거절 code로 막는다.
- 계획 변경: ACP bridge의 `ChatClient` 교체는 6단계가 아니라 7단계에서 한다. 진입점을 새 loop로 바꾸는 일이라, Goal 말고는 7단계 전에 연결하지 않는다는 규칙을 따른다.

## 채팅 진입점을 모두 채팅 API와 새 loop로 옮기고 `/api/chat`을 지운다 (2026-10-27)

- 위 "TanStack AI를 Effect AI로 전환한다 (2026-10-26)"의 7단계 첫 커밋 묶음이다. 커밋과 남은 일은 [effect-ai-migration.md](effect-ai-migration.md)의 7단계 "진행"에 있다.
- 모든 채팅 run이 새 loop로 돈다: 본 채팅, 외부 에이전트 직접 대화, 승인 재개, 내부 follow-up(알림, kanban, steered, workflow 이어가기), Goal. 부모 run이 만드는 서브에이전트는 `RunTools`로 돈다. `ChatLoop` 스위치와 TanStack 실행 경로를 지운다.
- run을 시작하면 core가 run 로그를 채우는 fiber를 AgentChat 서비스 scope에 fork한다. 페이지, ACP bridge, 내부 follow-up은 모두 그 로그를 읽기만 한다. `/api/chat`, `AgentChat.handle`·`hydrate`, run을 응답으로 바로 보내던 page delivery를 지운다.
- 다시 붙기는 `join`(path의 runId, `after` offset)뿐이다. `Last-Event-ID`, `?offset=`, `X-Run-Id` 규칙은 `hydrate`와 함께 없어졌다. 그 run의 로그가 아닌 offset은 `invalid_stream_offset`이다.
- 앱 연결: `ChatApi`를 server에 직접 붙이지 않는다. React Router resource route가 web handler로 넘기는 방식을 둔다. 다른 API가 아직 route에 있고, route는 요청을 넘기기만 해서 옮겨 얻는 것이 적다. 앱 테스트는 같은 handler(`chatApiRoutes`)를 테스트 agent로 만든다.
- 취소와 재시작: 사용자의 취소와 세션 보관·삭제만 run을 `aborted`로 끝낸다. owner 종료로, 또는 종료 순서상 먼저 끊긴 로그 fiber로 controller가 abort된 run은 `failed/server_restarted`다. "테스트의 Fiber와 네이티브 SDK 게이트 (2026-10-07)"의 규칙을 새 loop에서도 지킨다.
  - 취소는 run의 controller를 우리 reason(`cancel_requested`)으로 abort하기만 한다. TanStack의 `RUN_CANCEL_REASON`과 `requestRunCancel`은 쓰지 않는다. `chat_runs.cancel_requested`도 더 쓰지 않는다. TanStack sandbox가 detach와 취소를 가르던 열이고, 앱에는 읽는 곳이 없다.
- 사용자 턴의 `createdAt`은 서버가 요청을 받은 시각이다. 페이지는 시각을 보내지 않는다.
- client가 끊은 SSE는 로그 읽기를 abort해서 바로 닫는다. 로그 reader에 `return`을 묻지 않는다. async generator는 대기 중인 읽기가 끝나야 답하므로, 조용한 run에서는 다음 로그 항목까지 stream이 열려 있게 된다.
- ACP bridge는 `ChatApi`의 `HttpApiClient`로 run을 보내고 SSE를 editor의 session update로 넘긴다. run이 승인을 기다리며 끝나면 editor에 하나씩 묻고 resume run으로 답한다. 세션을 다시 열면 snapshot 한 페이지(500개)를 보여 준다. 화면 상태가 필요 없어 atom은 쓰지 않는다.
- BTW는 `ChatApi`의 `btw` 그룹(`messages`, `ask`)이다. 답은 요청과 떨어져 돌아서 패널을 닫아도 저장된다. BTW run은 `btw_threads.messages`만 쓰고 run·interrupt 행을 남기지 않는다.
- 단발 모델 호출(권한 분류, 턴 요약, 리포트 진단, 메모리 해석, 개선 해석)은 `generateText`·`streamText`다. 사용량 수치를 보내지 않은 응답은 사용량 행을 남기지 않는다.
- release 전에 `migrateTanStackRows`를 등록해야 한다. 등록 전에는 옛 행의 TanStack metadata를 새 loop가 읽지 않으므로, 새 loop가 다시 쓴 thread에서 `finishReason`·`model`·`source`가 빠질 수 있다.
  - 등록했다(2026-10-27, `1abbb951`). "채팅 저장 행에서 TanStack 메타데이터를 지운다 (2026-10-26)"의 "등록"에 있다.

## TanStack 패키지를 지운다 (2026-10-27)

- 위 "TanStack AI를 Effect AI로 전환한다 (2026-10-26)"의 7단계 둘째 커밋 묶음이다. 커밋과 검사 결과는 [effect-ai-migration.md](effect-ai-migration.md)의 7단계 "2번 진행"에 있다. 저장소에 TanStack AI 패키지, patch, import가 남지 않는다.
- 아래 표의 TanStack 부품을 말하는 결정은 같은 역할의 우리 모듈로 읽는다. 계획의 "대체 결정이 필요한 decisions.md 항목"이 이 표로 대체된다. 표에 없는 동작 차이는 이 항목과 앞의 Effect AI 항목들에 따로 적었다.

| TanStack                                                     | 지금                                                                  |
| ------------------------------------------------------------ | --------------------------------------------------------------------- |
| `chat()` agent loop, middleware                              | `loop/run.ts`의 run loop와 `RunHook`                                  |
| provider adapter                                             | `model/`의 `LanguageModel.make` 모델과 `@effect/ai-openai-compat`     |
| `toolDefinition`, Standard JSON Schema(`toToolSchema`)       | `RunTool`(`tools/run-tool.ts`), draft-07 파라미터(`tools/schema.ts`)  |
| `LazyToolManager`                                            | `tools/discovery.ts`                                                  |
| `@tanstack/ai-mcp`                                           | `mcp/client.ts`                                                       |
| `withPersistence`, `@tanstack/ai-persistence` store          | `RunStore`(`loop/store.ts`)                                           |
| `memoryStream`, `StreamDurability`                           | `RunLog`(`loop/run-log.ts`), Goal은 `sqliteRunLog`                    |
| `useChat`, `ChatClient`, `/api/chat`, `reconstructChat`      | 채팅 API(`api/chat-api.ts`)의 `snapshot`·`run`·`join`, `useAgentChat` |
| `convertMessagesToModelMessages`(노드로 만든 예전 thread)    | `agent/history.ts`의 `sessionMessages`                                |
| `modelMessagesToUIMessages`(화면 메시지)                     | `chat-state/snapshot.ts`의 `shownMessage`                             |
| `@tanstack/ai` patch(`Symbol.for("tanstack-ai.toolResult")`) | `failureResult`(`tools/failure.ts`)                                   |
| `@tanstack/openai-base` patch(lifecycle event의 run id)      | 우리 loop가 run id를 직접 싣는다                                      |

- 예전 세션의 thread를 노드에서 만들 때 TanStack의 규칙을 그대로 옮긴다. 다른 점은 둘이다. `blockOrder`를 쓰지 않고, 빈 사용자 턴을 thread에 넣지 않는다. "빈 사용자 텍스트의 재유입 방지 (2026-10-05)"와 같은 방향이다.
- history projection은 원본 thread를 `StoredMessage` Schema로 decode하고, 맞지 않으면 `invalid-transcript`다. TanStack 때는 역할만 확인했다. 로컬 DB 사본의 모든 thread가 decode된다.
- provider tool descriptor에는 TanStack factory가 없다. `ProviderToolRuntime.compose`는 Effect AI 도구만 만들고, factory 실패(`ProviderToolFactoryFailure`)도 없어졌다.
- TanStack과 비교하던 테스트를 지웠다: 모델 목록, provider tool factory, SSE 응답의 durability, Standard Schema 변환, MCP 도구의 TanStack 대비 결과. 요청이 같은지는 `0e0e7f0d`에서 고정한 golden 파일로 확인한다.
- `vp run typecheck`의 exit code는 경고에도 1이다. 이 묶음은 새 경고를 더하지 않았다.

## 전환 뒤 백엔드를 Effect의 상태와 실행 모델로 맞춘다 (2026-10-28)

- 위 "TanStack AI를 Effect AI로 전환한다 (2026-10-26)"의 7단계 뒤 후속 정리다. 사용자가 고른 범위: SDK가 남긴 Promise 경계, Effect Crypto id, `runSyncWith`와 `runSync`, `MutableRef`·`let` 상태, 이름 정리, lint 끄기 주석, `Effect.sync`. 커밋은 `5503f878`부터 `56ebc032`까지다.
- `vp run typecheck`가 0으로 끝난다. Effect LS 경고를 끄지 않고 코드를 고쳤다(`5503f878`).
- 동기 실행: 서비스와 모듈은 `Effect.runSync`·`runSyncWith`로 Effect를 꺼내지 않고 Effect를 돌려준다. 남긴 동기 경계는 넷이다.
  - `runtime/synchronous-path.ts`, `runtime/synchronous-crypto.ts`, `runtime/node-platform.ts`: 동기 API만 받는 호출자(모듈 load, 앱 서버 설정)를 위한 경계다.
  - 브라우저의 `browserCrypto`(`session-lease.ts`, `draft-images.ts`)
  - 스크립트는 `NodeRuntime.runMain`이나 top-level await로 한 Effect 프로그램을 돈다. eval은 `ManagedRuntime`을 쓴다.
- Promise 경계는 Promise를 요구하는 SDK와 host 쪽에만 둔다(`nativePromise`, `runNativeEffect`). 우리 서비스끼리는 Effect로 잇는다.
  - OAuth: `CredentialStore`, `PasswordEntry`, `SubscriptionOAuthClient`, 계정 로그인이 Effect와 Stream을 돌려준다. 키체인은 `OAuthKeychain` 서비스이고 테스트는 메모리 키체인을 쓴다. 로그인 취소는 상태만 바꾸고 바로 돌아오며, 콜백 서버 종료와 결과 통지는 그 뒤에 이어진다. run의 계정 고정은 Scope로 잡고 푼다(`releaseRun`을 지웠다).
  - MCP와 외부 에이전트: 연결 표와 연결마다의 상태를 `SynchronizedRef`로 두고, 연결 시도와 도구 탐색은 서비스 Scope의 Fiber로 둔다. 같은 시도를 기다리는 호출자들은 그 Fiber를 같이 기다리고, 기다림을 멈춰도 시도는 멈추지 않는다. 쓰이지 않게 된 `McpOperationFailed`, `ExternalAgentOperationFailed`를 지웠다.
  - `NativeSearchClient`(native-search의 worker 계약)는 그대로 둔다. 네이티브 읽기 계층을 다시 설계할 때 함께 본다.
- id는 Effect `Crypto`의 `randomUUIDv7`·`randomUUIDv4`로 만든다(`bb80beeb`).
- 상태: 바꿔 쓰는 변수, `MutableRef`, `MutableHashMap`, `EventTarget`, 상태를 바꾸는 `Effect.sync` 대신 `Ref`, `SynchronizedRef`, `SubscriptionRef`, `PubSub`, `Deferred`, `Latch.make`를 쓴다.
  - 확인하고 바꾸는 일은 `Ref.modify` 하나로 한다. DB 읽기를 잠금 안에 두지 않는다. sqlite 연결 하나를 쓰는 transaction과 서로 기다릴 수 있기 때문이다. 큐 예약은 읽은 뒤 `Ref.modify`에서 다시 확인한다.
  - 같은 일을 여러 호출자가 기다리면 `SynchronizedRef`에 Fiber를 두고, Fiber가 끝나며 표에서 지우는 일은 같은 잠금을 기다린다. 그래서 표에 넣기 전에 지우지 않는다.
  - 앱 변경 알림(`AppEvents`)은 `PubSub`와 `SynchronizedRef`다. 번호 매기기와 발행을 잠금 하나 안에서 해서 구독자는 번호 순서대로 받는다. SSE 스트림은 같은 잠금 안에서 구독하고 시작 번호를 읽는다. `publish` 계열과 `revision`은 Effect다.
  - 작업 기록의 변경 알림은 콜백 집합 대신 `PubSub`다. `waitForChange`는 구독해서 받는다.
  - `liveRuns.claim`은 객체 하나를 받고, 쓰이지 않던 `onEnded`를 지웠다. `SteerCut.cut`은 Effect다.
- `Effect.sync`는 네이티브 동기 부수 효과를 감쌀 때만 쓴다. 값만 만드는 곳은 `Effect.succeed`다. 남긴 것:
  - Node·OS와 SDK 호출: `host-system`, sqlite 열기·닫기·migration, native-search와 worker의 `close`·`cancel`·`ref`·`unref`, `AbortController.abort`, `removeEventListener`, `SandboxManager`, secretlint redactor 만들기, ACP SDK의 `notify`, QuickJS에 답 넣기, `URL.revokeObjectURL`
  - 앱의 React `setState`와 콜백, `window.location`
  - 네이티브 콜백이 동기로 읽는 상태는 네이티브 자료구조로 둔다: 셸의 실행 중 명령 집합(프로세스 종료 hook), 외부 에이전트의 `handlers` 표(SDK 콜백), 코드 워커의 console 기록(QuickJS console 콜백), 앱의 backend 재시작 표시(`useSyncExternalStore`)와 work trace의 EventSource 상태
  - 채팅 세션·BTW atom의 쓰기는 호출의 `get.set`이다. registry의 `Atom.set`과 달리 새 호출이 이전 호출을 대신하면 늦은 쓰기를 버린다. 읽기는 `Atom.get`이다.
  - `chat.ts`의 `windowTokens`·`windowKnown`: 모델 runtime의 동기 API다.
  - 테스트 fake의 호출 수 세기
- 미룬 것:
  - 워크플로 엔진의 `executions` 표. 값이 effect/workflow의 바꿔 쓰는 `WorkflowInstance`를 따라가므로 엔진을 다시 설계할 때 본다. 등록 표만 `Ref`로 옮겼다. 다시 실행할 때 새 instance를 넣고 interrupt 표시를 옮기는 일은 yield 없이 한 번에 일어나야 한다. 표만 `Ref`로 바꾸고 기록을 바꿀 수 없게 하면 그 사이에 interrupt가 끼어 표시를 잃을 수 있다.
  - native-search의 eslint 끄기 주석(`native-vector-index.ts`, `vector-index.ts`). 네이티브 읽기 계층을 다시 설계할 때 본다. 다른 oxlint 끄기 주석은 코드를 고쳐 지웠다(`3d0f4baf`). 이 주석 3개도 2026-11-09에 코드를 고쳐 지웠다(아래 "native 소유자와 세대 게이트는 Layer에서 받는다").
- 이어서 한 것(`77d85a4d`부터 `27ea313e`까지):
  - 하위 에이전트의 heartbeat가 처음 시각을 계속 적던 문제를 고쳤다(`77d85a4d`). `keepAlive`가 UPDATE 문을 한 번 만들고 `Effect.forever`로 되풀이해서, 1분 넘게 도는 시도가 `HeartbeatLost`로 끝났다. 이제 매번 시계를 읽는다. 이 문제는 main의 `91b8f349`에서 들어왔고 릴리즈에는 없다.
  - 시각은 `Clock.currentTimeMillis`와 `DateTime.now`로 읽는다. memory-agent에는 `currentTimeMillisUnsafe`와 `DateTime.nowUnsafe`가 남지 않았다. 워크플로의 ledger 사건과 Plan을 닫는 도우미는 시각을 인자로 받는다. 영속 큐의 `settle`은 시각을 받아 문장을 만든다.
  - `SessionLeases`는 lease를 `Ref`에 두고, 모든 메서드가 Effect를 돌려준다. 시각을 주입하던 인자를 지우고 테스트는 `TestClock`을 쓴다.
  - 구독 OAuth의 응답 스트림은 손으로 쓴 버퍼 대신 Effect의 `Sse.decode`로 나눈다. 두 provider 모두 `retry`를 보내지 않으므로, `retry`나 너무 큰 사건은 끊긴 응답으로 다룬다.
  - 시각 주입 인자는 남겼다: `makeRouteCatalog`·`RouteCatalog.layerFrom`, `workspaceInstructions`, `SubscriptionOAuthClientOptions.now`. 테스트와 사용량 확인 스크립트가 넘긴다. 넘기지 않으면 Effect의 시계를 읽는다(OAuth의 `now`는 `Date.now`).
  - 개발 서버의 `createDevelopmentBoundary`(`startedAt`)와 앱 React 렌더의 `DateTime.nowUnsafe`는 동기 경계라서 남겼다.
  - fetch 응답 본문 읽기(`nativePromise(() => response.text())`)는 Promise 경계로 둔다. OAuth harness는 주입한 `fetch`를 써서 `HttpClient`로 옮기지 않았다.
  - 결과: memory-agent 전체 테스트(206 파일, 1221개)는 부하 아래에서 native-search 시작 시간초과로 7 파일이 실패했다. 이 파일들은 따로 돌리면 통과한다. 앱 테스트(40 파일, 145개), `vp run test:browser`(5 파일, 12개), `vp check`, `vp run typecheck`가 통과한다.
- 결과(2026-10-28): memory-agent 전체 테스트(206 파일, 1220개), 앱 테스트(40 파일, 145개), `vp run test:browser`(5 파일, 12개), `vp check`, `vp run typecheck`가 통과한다. 로컬 DB 검사 도구는 실패 없이 끝난다.

## 반복과 분기는 조합자로 쓰고, 툴 출력은 컨텍스트 크기로 자른다 (2026-10-28)

- `let`과 `while`을 쓰지 않는다. Effect v4 code-style 문서의 Looping 예시(`Effect.gen` 안의 `let`과 `while`)도 따르지 않는다. 바꿔 쓰는 변수는 반복과 클로저 사이에서 충분히 격리되지 않고, 이름 있는 조합자가 반복의 목적을 더 잘 드러낸다.
  - 반복은 목적에 맞는 조합자로 쓴다: 다 읽을 때까지 읽기는 `Stream.paginate`, 앞서 읽기는 `Stream.mapEffect`의 `concurrency`, 누적은 `Stream.mapAccum`·`scanEffect`, 일찍 멈추기는 `Stream.takeUntil`·`take`·`runLast`, 찾다가 멈추기는 `Effect.findFirst`, 차례로 접기는 `Effect.reduce`. 순수한 반복은 `Array.scan`·`takeWhile`·`unfold`·`findFirstIndex`로 쓴다.
  - `for`와 `if`도 같은 기준이다. 조합자가 맞으면 그것을 쓴다(`Effect.forEach`, `Effect.when`, `Match`, `Option`). 조건을 줄여 읽는 복합 guard만 `if`로 둔다.
  - 맞는 조합자가 없으면 손으로 쓴 재귀를 쓰되 깊이가 작은 곳에만 둔다. JS에는 꼬리 호출 최적화가 없다(예: 정렬된 배열의 이진 탐색).
- files 영역을 이렇게 바꿨다(`ef487739`). 이전 구현 사본과 같은 입력으로 결과를 비교해 같음을 확인했다. 목록은 52,000개 파일의 잘림까지, 검색은 대소문자·줄 경계·재개 위치·한 페이지 파일 수 경계까지 비교했다.
- 모델에게 가는 툴 출력은 컨텍스트 크기로 자른다. 프로세스 출력은 바이트 수가 아니라 쓸 항목 수로 자른다. 256 MiB 같은 바이트 상한은 모델이 받는 양과 상관이 없어서 지웠다.
  - `list_files`·`list_outside_files` 페이지는 경로 500개에 더해, JSON 따옴표와 쉼표를 포함한 글자 수 16,000자(`listPageCharacters`) 안에 든다. 남은 경로가 있으면 적어도 하나는 담는다. 읽기 페이지는 16,000자, 검색 페이지는 100건과 12,000자다.
  - git 목록(`ls-files`)은 walk와 같은 `walkLimit`(50,000개)에서 읽기를 멈추고 `truncated`로 알린다. 멈춘 git은 종료를 기다리지 않고 Scope와 함께 끝낸다. git grep 후보도 50,000개를 넘으면 좁히기를 버리고 모든 파일을 검색한다.
  - shell 출력은 스트림마다 앞 2 KiB와 뒤 14 KiB를 남긴다(이전 8 KiB + 56 KiB). SKILL.md와 `.agents/workflow-rules.json`은 32,000자를 넘으면 `too_large`로 쓰지 않는다(이전 256 KiB). 읽기 전에는 UTF-8이 UTF-16 한 단위에 최대 3바이트를 쓰는 점으로 32,000 × 3바이트를 넘는 파일을 먼저 거른다.
- memory-agent의 나머지 영역(src·tests·bench·eval)도 같은 기준으로 바꿨다(`4f80ef25`…`c145e2b6`). native-search(`turbovec` 읽기 계층)는 따로 다룬다. apps/agent와 tools는 Effect 백엔드가 아니어서 이번 범위에 넣지 않았다.
  - 기다리며 다시 보기는 `Effect.repeat`의 `until`·`times`로 쓴다(`times: N`은 N+1번 실행이다). 페이지를 다 읽는 반복은 `Stream.paginate`로, 응답 본문 프레임 읽기는 `Stream.fromReadableStream`과 `scan`·`takeUntil`·`runLast`로 쓴다.
  - 네이티브 콜백과 테스트 가짜가 동기적으로 바꾸는 상태는 `MutableRef`에 둔다. 엔진이 자기 자신을 참조하는 곳은 `Deferred`로 푼다. 던질 수 있는 동기 호출의 대체값은 `try`와 `let` 대신 `Option.liftThrowable`로 고른다.
  - guard는 `Effect.when`으로 쓴다. 조건에 따라 줄을 모을 때는 `Option`과 `Array.getSomes`를 쓴다.
  - 같은 몸체를 여러 입력에 돌리던 테스트는 `it.effect.each`·`describe.each`나 한 테스트 안의 `Effect.forEach`로 바꾸되 테스트 이름은 그대로 둔다.
  - 동작이 바뀌지 않았는지는 HEAD 사본(`*-old.probe.*`, 커밋 전 삭제)과 같은 입력으로 출력을 비교해 확인했다. 유료 실행 평가(live-*, structured-memory의 live 모드)는 타입 검사만 했다.
- 그 뒤 tools/profile과 tools/chat-store-check도 바꿨다(`07b65b6b`). anti-slop Oxlint 플러그인(`tools/oxlint/anti-slop`)은 가져온 코드라서 이 기준을 적용하지 않는다. lint·fmt 대상에서도 빠져 있다. 반복을 조합자로 바꿔 봤지만 규칙 진단은 같았고, 원본과 달라지면 다시 가져올 때 충돌만 늘어난다.
- 사용자 결정: anti-slop 플러그인을 `lint/anti-slop`으로 옮겼다. `tools`는 memory-agent의 에이전트 도구(`src/tools`)와 이름이 겹쳐 헷갈리고, 플러그인은 이 저장소의 커스텀 린트 규칙으로만 쓰인다.
- 사용자 결정: apps/agent도 같은 기준을 적용한다. 위에서 범위에서 뺀다고 한 것을 바꾼다.

## Schema 클래스는 brand로 이름을 갖는다 (2026-10-28)

- `Schema.Class`·`Schema.TaggedError` 같은 Schema 클래스는 두 번째 타입 인자로 `{ readonly brand: unique symbol }`를 단다. brand가 없으면 필드 모양이 같은 다른 값도 그 클래스 타입으로 통과한다. Effect SCHEMA.md의 클래스 branding과 같은 방식이고, brand는 인스턴스 타입에만 교차되며 런타임 값은 없다.
- Effect LS의 `schemaClassMissingBrand`를 memory-agent와 apps/agent tsconfig에서 error로 올렸다. tools/chat-store-check는 memory-agent 설정을 이어받는다.
- brand를 단 뒤 `traceStream`의 `new Response(...)`가 undici-types의 `Response`로 추론되어 서비스 타입을 이름 붙일 수 없게 됐다(TS2883). `json`처럼 전역 `Response`를 반환하는 `eventStream`으로 감쌌다. undici-types는 `@types/node`의 하위 의존성이라 따로 지울 것이 없다.

## 임베딩 worker는 닫힐 때 모델을 내려놓는다 (2026-10-28)

- memory-research-lab 실행 한 번이 보고서를 다 쓴 뒤 `libc++abi: terminating due to uncaught exception of type std::__1::system_error: recursive_mutex lock failed: Invalid argument`로 끝났다. 임베딩 worker는 모델을 dispose하지 않고 끝났다. 그래서 onnxruntime 세션이 프로세스 종료까지 남아 있다가 정적 소멸자와 겹친 것으로 본다.
- 고친 뒤 비교: 수정 전 전체 lab 6회와 수정 후 2회 모두 exit 0, 회당 약 200초였다. 이 abort는 다시 나오지 않아서, 이 수정이 막는다는 것은 확인하지 못했다.
- 모델이 로드되면 worker 레이어의 scope에 dispose를 단다. 호스트가 worker를 닫으면(close 메시지) worker의 launch fiber가 인터럽트되고 레이어 scope가 닫힌다. 그래서 스레드가 끝나기 전에 세션을 놓는다.
- `Embed`의 세션 실행은 인터럽트되지 않는다. 취소된 요청도 그 batch가 끝날 때까지 기다리므로 dispose가 실행 중인 세션과 겹치지 않는다. 서버는 한 번에 한 요청만 받으므로, 취소 뒤 다음 요청이 앞 batch와 겹쳐 돌지도 않는다.

## Workflow 엔진 교체를 목표로 두고, admission과 조회를 먼저 엔진에서 뗀다 (2026-10-28)

- 사용자 결정: owner workflow 엔진(`workflow/owner-workflow-engine.ts`)을 Effect의 `ClusterWorkflowEngine` + `SingleRunner`로 옮기는 것을 목표로 둔다. 최종 교체 여부는 spike 결과로 정한다.
- 사용자 결정: 아래 두 일을 엔진 교체보다 먼저 한다. 둘 다 교체하지 않아도 필요한 일이다. 2026-10-29부터는 정상화 다음 단계다(아래 "Workflow 개편은 지금 엔진과 Goal 상태 기계의 정상화부터 한다 (2026-10-29)").
  - admission을 엔진 저장소에서 뗀다. 지금 `admitWith`는 run binding과 `owner_workflow_executions` INSERT를 한 transaction에 둔다. 바꾼 뒤에는 binding과 실행 의도 행을 한 transaction에 쓰고, 엔진에는 결정적 executionId로 멱등하게 보낸다. 시작할 때 의도만 있고 실행이 없는 행을 다시 보낸다. 같은 executionId에 다른 payload가 오면 거절하는 owner 펜스(workflow README Invariants)는 이 층이 지킨다. cluster의 `run`은 payload를 비교하지 않는다.
  - 앱이 읽는 durable 조회를 앱 소유 표로 옮긴다. `RelayedApprovals`, `ProviderRetries`(재시도 순번), `HumanDecisions`, `GoalExecutions`는 `OwnerWorkflowStorage`를 직접 읽지 않는다. cluster에는 workflow별 목록 API가 없다. 지금 조회는 호출마다 그 workflow의 이력 전체를 decode한다.
- 그다음 순서는 다음과 같다. 교체와 drain의 세부는 아직 정하지 않았다.
  1. spike: cluster 엔진을 공유 `SqlClient`와 `runnerStorage: "memory"`로 돌려 세 가지를 잰다. clock 발화 지연, 놀 때의 SQL 문장 수, 재시작 뒤 재개 지연이다.
  2. 교체: 0.0.17의 진행 중 행은 cluster 형식으로 변환하지 않고 owner 엔진이 끝까지 처리한다(drain).
- 2026-10-10 기록 복원: Effect 실행 경계 계획의 EFX-02는 `ClusterWorkflowEngine` + `SingleRunner`를 첫 production 후보로 계약 테스트했다. 독립 SqlClient transaction이 owner run binding과 첫 durable 요청을 원자적으로 묶지 못해서 후보에서 뺐고, `WorkflowEngine.makeUnsafe`로 owner 엔진을 만들었다. 이 판단이 이 문서에서 빠져 있었다. 공유 `SqlClient`로 바뀐 지금도 이 조건이 풀렸다는 근거는 없다. 위의 admission 분리가 이 조건을 엔진 선택과 떼어 놓는다.

## Workflow 개편은 지금 엔진과 Goal 상태 기계의 정상화부터 한다 (2026-10-29)

- 사용자 결정: workflow 개편은 네 단계를 이 순서로 한다.
  1. 정상화: owner 엔진, Goal 상태 기계, 칸반 worktree 정리에서 고장 난 것과 대기 지연을 고친다. 저장 형식은 거의 바꾸지 않는다.
  2. 엔진에서 떼어 내기: admission 분리와 앱 소유 조회 표(위 2026-10-28 항목).
  3. 엔진 spike: `ClusterWorkflowEngine` + `SingleRunner`를 1단계를 마친 owner 엔진과 비교한다. 합격 기준은 "owner 엔진보다 나빠지지 않는다"이다.
  4. 카드 작업 공간 준비 방식 spike: 기준선은 지금 방식에 정리를 더한 것이고, 비교 대상은 worktree 재사용 pool과 허용 목록 COW 복제다.
- 정상화를 먼저 하는 이유:
  - 사용자가 처음 말한 목표(안정성, 메모리 누수, Goal 전환이 안 됨)가 바로 이 결함들이다.
  - 엔진 spike는 고친 owner 엔진을 기준선으로 삼아야 비교가 공정하다.
  - Goal 전환 막힘은 `workflow/workflow.ts` 상태 기계에 있어 엔진을 바꿔도 남는다.
  - 저장 형식을 거의 바꾸지 않아 0.0.17의 진행 중 행을 옮길 필요가 없다.
- 1단계에서 고칠 결함:
  - owner 엔진이 `WorkflowEngine.makeUnsafe`에 `awaitComplete`를 넘기지 않는다. 그래서 대기하는 호출자가 `suspendedRetrySchedule`(최대 30초)로 poll하고, 매번 admit, resume, body replay를 하며, scope fork를 닫지 않는다.
  - `executions` Map에서 항목을 지우지 않고, resume마다 만든 scope를 닫지 않는다.
  - `settleNewGoalRequest`가 run이 진행 중이거나 중단된 상태에서 `accepted`를 돌려주어 `transition_pending`에 멈춘다. 새 Goal 요청의 거절은 흔적이 남지 않는다.
  - 카드 worktree가 `halt`와 새 Goal 전환 경로에서 정리되지 않는다. Goal 부모 폴더와 `ctx/*` 브랜치도 지우지 않는다.
- 대가: owner 엔진에만 하는 수정은 엔진을 교체하면 버려진다. 변경이 작고, spike가 실패하면 어차피 필요하다.

## Workflow 정상화의 미정 항목을 정한다 (2026-10-29)

- "체감 없는 업그레이드"의 정의: 일반 재시작과 같은 표시 말고는 사용자가 따로 할 일이 없다. 진행 중 run은 지금처럼 `server_restarted`로 끝나고, 대기 항목만 이어진다.
- 막힌 세션은 이미 있는 `Workflows.reconcile`을 넓혀 고친다.
  - `reconcile`은 phase가 어긋나면 새 revision과 ledger `state reconciled`를 남긴다. 지금은 `execute`·`verify` phase만 고친다. 이것을 Goal 상태 불변식 검사 기준으로 넓힌다.
  - 순수 파생 함수로 phase를 계산하는 방식은 고치는 경로를 하나 더 만들어 뺐다.
  - 고친 세션의 실행 상태는 `stopped`로 고정해, 업그레이드 직후 자동 run이 시작되지 않게 한다.
- `Workflows.locked`의 session key lock(`keyedSerialLimit`)을 뺀다. "DB 읽기를 잠금 안에 두지 않는다"는 규칙 위반으로 본다.
  - 앱의 SQLite 연결은 하나이고, transaction(`BEGIN IMMEDIATE`)이 끝날 때까지 semaphore로 그 연결을 쥔다(`db/sql-client.ts`). 그래서 key lock 없이도 세션의 read-modify-write는 하나씩 돈다.
  - key lock은 이득 없이 교착 위험만 만든다. transaction 안에서 `Workflows`를 부르면, key lock을 쥔 쪽은 연결을 기다리고 transaction 쪽은 key lock을 기다릴 수 있다.
- 카드 worktree 보존
  - `Blocked`·`HumanDecision` 카드의 worktree는 Goal이 살아 있는 동안 폴더로 둔다.
  - Goal이 끝나거나(완료, supersede, halt) 마지막 lease 뒤 14일 동안 활동이 없으면 `Cancelled`처럼 정리한다. 스냅샷 커밋 뒤 폴더를 지우고 카드 브랜치만 남긴다. 다음 lease와 `resolved` 뒤 재검증은 그 브랜치에서 worktree를 다시 만든다.
  - `Stop`·`Replace`로 보드에서 빠지는 카드는 지금처럼 `Cancelled`로 정리한다.
- 사용자 결정: 취소 카드의 스냅샷 브랜치는 지우지 않는다.
  - 로컬 보관이 문제가 되면 지우지 않고 원격에 올린다. 이어서 할 때 원격에서 checkout한다.
  - 원격에 올리면 진행 중 작업이 공개되므로, 사용자가 켤 때만 한다.
- 사용자 결정: `ctx/*` 브랜치는 자동으로 지우지 않는다. Goal 브랜치도 마찬가지다.
  - 정리가 필요하면 사용자가 부르는 브랜치 gc를 둔다. gc는 target 브랜치에 이미 들어간 브랜치를 정리한다.
  - `Done` 카드 브랜치는 지금처럼 정리 때 지운다. 내용은 squash로 Goal 브랜치에 들어가 있다.

## durable 행 보존 기준과 카드 작업 공간 복제 규칙 (2026-10-29)

- 사용자 결정: durable 행은 근거로 쓸 가치가 있으면 남기고, 아니면 운영에 필요 없어진 뒤 지운다. 근거는 다른 에이전트가 `read_evidence`·`trace_evidence`로 읽거나, 사람이 화면에서 보는 기록이다. owner workflow 엔진 표와 엔진 밖의 durable 표(`owner_rpc_operations`, `workflow_run_events` 등)에 모두 적용한다. 표마다의 분류는 엔진에서 조회를 떼어 내는 단계에서 한다.
  - 엔진 표는 에이전트도 사람도 근거로 읽지 않는다. 승인 답은 이미 memory node(`tool_result`의 `permission`)에 남는다.
  - 지금 지우는 행은 `owner_workflow_clocks`뿐이다.
  - `owner_workflow_executions`는 provider 재시도 순번을 세는 데 쓰인다. 그래서 순번을 앱 소유 표로 옮기기 전에는 지우지 않는다.
- 카드 worktree에 base의 gitignore 폴더를 COW로 복제하는 방식을 고를 경우의 규칙:
  - 허용 목록 대신 제외 규칙을 쓴다. ignore 폴더를 모두 복제하되 `isCredentialPath`에 걸리는 경로, `.git`이 든 하위 폴더, 크기 상한을 넘는 폴더는 뺀다.
  - 복제한 경로는 worktree에서 `git check-ignore`로 다시 거른다. 복제한 경로가 커밋에 들어 있으면 실패시킨다.
  - 커밋 직전에 staged 변경을 secretlint 권장 preset으로 검사한다. 복제 단계에서는 검사하지 않는다. 내용 검사라 `node_modules`를 모두 읽으면 준비가 느려지기 때문이다.
- 사용자 결정: AgentFS(Turso)는 카드 작업 공간 후보에서 뺀다. 공식 README·MANUAL을 확인한 결과(2026-10-29) 이득이 미묘했다.
  - `agentfs init --base`와 `agentfs mount`로 상시 overlay mount는 된다. macOS는 NFS, Linux는 FUSE다.
  - lower를 카드 worktree로 두면 `node_modules`가 없어 준비 비용이 줄지 않는다.
  - lower를 base checkout으로 두면 사용자의 브랜치와 미커밋 변경이 보인다. 카드 커밋도 overlay 안의 `.git`에 쌓인다.
  - lower를 base의 `node_modules`로만 두면 COW 복제와 같은 일을 NFS mount로 하는 셈이다.
  - BETA이고, Windows mount는 문서에 없으며, 별도 CLI 설치가 필요하다.

## Workflow 정상화 설계의 구조 결정 D1–D4 (2026-10-29)

설계 문서는 `docs/designs/workflow-normalization.md`(1단계 정상화)에 있다. 아래 "Workflow 정상화 설계 리뷰 반영" 항목이 이 항목의 D1 범위, D2, D3 일부, D4를 바꾼다.

- 사용자 결정 D1: Goal 상태 전이는 순수 함수 `transition(state, event)` 하나에 모은다.
  - `GoalState`와 `GoalEvent`는 `Schema.TaggedUnion`이다. 구현은 `Match.valueTags`를 겹쳐 써서 모든 (상태, 사건) 쌍을 적는다. 쌍 하나가 빠지면 컴파일이 실패한다.
  - 같은 결과의 쌍은 `Match.tags`·`Match.whenOr`로 묶되, 묶은 tag를 모두 이름으로 적는다. `Match.orElse`와 기본 분기는 쓰지 않는다. ts-pattern과 같은 보장을 Effect `Match`로 얻으므로 새 의존성은 더하지 않는다.
  - 저장된 다섯 값(phase, `goal.status`, `plan.status`, 실행 상태, 새 Goal 요청)과 `GoalState`는 Schema decode/encode로 오간다. 저장 형식은 바뀌지 않는다.
  - 도달할 수 있는 상태는 테스트가 너비 우선으로 모은다. 그 결과로 `docs/goal-transitions.md`를 만들어 사람이 리뷰한다.
- 사용자 결정 D2: owner 실행의 상태 값에 `failed`를 더한다.
  - `owner_workflow_executions`의 status CHECK를 바꾸려고 표를 다시 만든다. 같은 재생성에서 `created_at`, `updated_at`, `failure_json` 열을 더한다.
  - `migrateDatabase`는 transaction을 열기 전에 외래 키를 끈다. 그래서 원래 표를 지워도 activities·deferreds·clocks가 cascade로 지워지지 않는다. 외래 키는 commit 직전에 검사한다.
  - 참조되는 표의 재생성을 migration 42번 하나로 묶어 둔 규칙(`goalHistoryMigration`)을 목록으로 넓힌다. 항목마다 보존할 표를 적고, 실행 전후의 행을 비교한다.
  - `failed` 실행은 시작 때 resume하지 않는다. 사용자가 다시 시도하면 `running`으로 되돌린다.
- 사용자 결정 D3: 사람 결정 요청을 "무엇을 묻는지"(occasion)와 "물을 때 본 사실"(facts)로 나눈다.
  - 엔진 payload에는 occasion만 넣는다. 같은 occasion은 항상 같은 payload이므로, 동시에 와도 lock 없이 하나로 모인다. key는 지금 문자열 형식대로 occasion에서 만든다. 그래서 executionId가 바뀌지 않는다.
  - 사실은 `human_decision_facts`에 덮어쓰지 않고 쌓는다. 질문은 하나로 남고, 화면에는 최신 사실과 "물은 뒤 바뀜"을 보인다. 오래된 사실(`factsSeq`)로 한 답은 `facts_changed`로 거절한다.
  - 뺀 안
    - 먼저 온 요청이 이기는 방식: 바뀐 사실을 조용히 버린다.
    - 앱 서비스가 먼저 확인하는 방식: 같은 프로세스 안의 경쟁만 막는다.
    - kind 전체로 key를 만드는 방식: 사실이 바뀔 때마다 같은 occasion의 질문이 늘고, executionId도 바뀐다.
    - 충돌하면 새 질문을 여는 방식: 그 질문의 key가 다시 필요하다. 카드 하나에 대기가 둘 생긴다. 동시 요청의 결함은 엔진 오류 채널이 `never`라 질문으로 바꿀 수 없다.
  - 칸반을 실제로 쓴 사람은 사용자 한 명이다(사용자 확인). 그래서 0.0.17 칸반 행은 fixture에 넣지 않는다. TypeScript migration 단계 하나와 migration 테스트로만 다룬다.
- 사용자 결정 D4: `failed` 실행의 다시 시도는 소유자별로 나눈다.
  - run이 기다리는 실행(`RelayedApproval`, `ProviderRetryWait`, `GoalExecution`)에는 다시 시도 경로를 두지 않는다. run은 `Fiber.join`으로 이 실행을 기다리므로, 실행이 결함으로 끝나면 run도 끝나고 no-replay 규칙상 다시 돌지 않는다. 사용자는 새 run을 보낸다.
  - 사람 결정은 결정 프롬프트에 다시 시도 버튼을 둔다. 저장소가 `failed`를 `running`으로 되돌리고 엔진이 같은 실행을 resume한다.
  - 뺀 안
    - 실행 단위 공통 retry: 끝난 run의 승인 대기를 다시 돌리면 아무도 답하지 않는 대기가 생긴다.
    - 다시 시도 없이 카드를 `blocked`로 보내는 방식: 같은 occasion은 같은 executionId라서, attempt 번호가 key에 없는 질문은 다시 물을 수 없다.

## Workflow 정상화 설계 리뷰 반영 (2026-10-29)

`docs/designs/workflow-normalization.md`를 EGM 리뷰(통합 보고서의 C1–C45)로 고쳤다. 사용자가 기술 판단을 맡겼다(2026-10-29). 아래 판단 기준은 사용자가 정한 목표다: 안정성과 누수 방지, Effect 권장 방식, 실제 시나리오가 끝까지 돎, 0.0.17 사용자가 체감하지 않는 업그레이드, 끝난 worktree 정리. 각 항목은 리뷰 근거를 코드와 로컬 DB로 다시 확인한 뒤 정했다.

- D2를 줄인다: 엔진 실행 status에 `failed`를 더하지 않고 표를 다시 만들지 않는다.
  - 엔진이 결과를 encode하지 못하는 결정적 실패만 `Complete{exit: die(OwnerWorkflowEngineError{reason: "result_unencodable"})}`로 저장한다. 라이브러리가 본문 결함을 저장하는 방식(`CaptureDefects`, effect 4.0.3 `workflow/Workflow.ts:732-734`, `:1023-1028`)과 같다.
  - SQL 쓰기 실패는 지금처럼 `running`으로 남아 다음 시작에서 다시 돈다. 일시 실패일 수 있다.
  - 이유: 본문 결함은 이미 `completed`로 저장되고, 로컬 DB의 실행 73건 중 `running`은 0건이다. 원안은 표 재생성, 참조 표 재생성 규칙의 일반화, `failed`를 읽는 소비자 셋(승인 응답, 사람 결정 목록, 카드 attempt 복구)의 수정을 부른다.
  - `created_at`·`updated_at`은 `ALTER TABLE ADD COLUMN`으로 더한다. 0.0.17 행은 NULL이다. `failure_json`은 두지 않는다.
- D4를 미룬다: 사람 결정의 다시 시도 버튼과 `HumanDecisions.retry`를 만들지 않는다.
  - D2의 `failed`가 없으면 되돌릴 상태가 없다. 실제로 생기는 실패(답 저장 뒤 카드 이동 실패)는 `Complete{failure}`라 원안도 다루지 못했다.
  - 그 경우 카드는 `human_decision`에 남고, 사용자는 카드 Stop·Replace로 빠져나간다. 지금 동작과 같다. 실패가 span·로그로 보이면 다시 정한다.
- D3를 줄인다. 핵심(occasion과 facts 분리, 쌓는 `human_decision_facts`, `factsSeq` 거절)은 그대로다.
  - 엔진 payload는 `{sessionId, goalInstanceId, cardId, key}`다. key는 문자열 그대로 둔다. `DecisionOccasion` union은 코드 안에서만 쓰고 지금 key 형식을 만든다.
  - 0.0.17 행 변환은 옛 payload를 지금 schema로 decode하고, 앱과 같은 Schema로 다시 encode한다. decode되지 않는 행은 그대로 두고 시작을 막지 않는다. 앱은 이미 그런 행을 건너뛴다.
  - 이전 사실을 펼쳐 보는 화면은 미룬다. 화면은 최신 사실과 "물은 뒤 바뀜"만 보인다.
  - 이미 있는 요청에 사실을 더하는 일은 admission 뒤 transaction 하나에서 한다. 엔진 호출은 transaction 밖에 둔다. 답했거나 닫힌 요청에는 더하지 않는다.
  - 비교와 답 기록 사이의 경합은 받아들인다. 사용자가 한 명이고 창이 짧다. 한 transaction으로 묶으면 엔진 resume과 교착한다.
- D1의 범위를 줄인다: `GoalState`는 `session_workflows.state_json`의 phase, Goal, Plan만으로 정한다.
  - 세션 실행 상태(이미 tag union)와 새 Goal 요청은 각자의 표와 서비스에 둔다. 앱 시작 검사가 둘이 Goal 상태와 맞는지 본다.
  - `transition`으로 옮기는 것은 `Workflows` 메서드 14개뿐이다. `WorkflowExecution`은 `stopped.reason`에 `state_reconciled`만 더한다.
  - 화면 위치(`chat`, `goal`, `plan`)는 모든 상태에서 허용한다. 진행 위치(`execute`, `verify`, `completed`)는 상태마다 정한다.
- 로컬 DB의 끝으로 갈 수 없는 세션 6개를 두 규칙으로 고친다. 6개 모두 칸반이 아니다.
  - R1: Goal이 `completed`인데 phase가 `execute`·`verify`면 phase를 `completed`로 둔다. 3개.
  - R2: Plan이 `completed`인데 Goal이 열려 있으면 Plan을 `executing`, phase를 `verify`로 둔다. Goal 완료 근거를 다시 기록하면 끝난다. 3개.
  - 그 밖의 모순은 phase를 `goal`로 둔다. 고친 세션은 모두 `stopped{state_reconciled}`다. 활성 `kanban_goals`가 있는 세션은 고치지 않고 로그만 남긴다.
  - 원인은 `updateProgress`가 Goal과 Plan status를 따로 바꾸고 phase를 바꾸지 않는 것이다. Plan만 완료로 바꾸는 진행 기록은 `goal_completion_required`로 거절하고, Goal 완료는 phase도 `completed`로 바꾼다.
- 새 Goal 요청 정산 규칙을 바로잡는다.
  - 프로세스 안에서 승인을 기다리는 run(`interrupted`)의 `accepted` 요청은 정상 대기다. run이 끝나면 다시 정산된다.
  - 갇히는 경우는 재시작 뒤뿐이다. 앱 시작 검사가 모든 `accepted` 요청을 정산한다. run이 `completed`가 아니면 `rejected{run_outcome_uncertain}`, `completed`면 지금 규칙이다.
  - 도구 호출 때의 거절은 영속하지 않는다. ledger에 쓰면 revision이 바뀌어 이미 `accepted`인 요청이 `workflow_changed`로 거절된다. 도구 결과, 화면 문구, 경고 로그로 보인다.
- 앱 시작 순서를 layer 의존으로 정한다.
  - 새 marker 서비스 `WorkflowStartup`이 Goal 상태 검사, 세션 실행 상태 검사, `accepted` 정산을 한다. owner 엔진이 이 서비스에 의존하므로 어느 workflow도 검사 전에 resume하지 않는다.
  - 새 `CardWorkspaceJanitor` layer가 만들어질 때 sweep을 돈다. 칸반 오케스트레이터가 janitor에 의존하므로 sweep이 recover보다 먼저다.
- 대기 schedule: 세 workflow 정의(`RelayedApprovalExecution`, `ProviderRetryWait`, `GoalExecution`)에 `suspendedRetrySchedule`을 둔다. 1초에서 2배씩, 상한 5분이다. `awaitComplete`만으로는 재호출이 줄지 않는다. 라이브러리가 hook과 schedule sleep 중 먼저 끝나는 쪽을 쓰기 때문이다.
- 카드 worktree 정리의 범위를 줄인다.
  - 소유는 폴더의 goalInstanceId가 이 DB의 `kanban_goals`에 있는지로 판정한다. `card_worktrees` 표와 owner 표식 파일은 두지 않는다. 이 규칙은 업그레이드 전에 남은 폴더도 덮는다.
  - `settleGoal`은 오케스트레이터 `tick`의 닫힌 Plan 분기와 supersede 분기에서 부른다. `stopSession`(대화 삭제)에서는 부르지 않는다. 디스크를 지우지 않는다는 결정("Goal을 실행한 대화를 지우면 Goal 기록도 같이 지운다 (2026-10-25)")과 맞춘다.
  - halt 때 lease 중이던 카드는 delivery가 끝날 때 정리한다.
  - sweep 동작은 사용자 설정이 아니라 코드 상수다. 첫 릴리즈는 기록만 하고, 다음 릴리즈에서 지우기로 바꾼다. 지울 때도 스냅샷 커밋 뒤 제거한다.
- 위 "미정 항목" 항목의 "마지막 lease 뒤 14일" TTL과 `resolved` 뒤 worktree 재생성을 미룬다.
  - 사람이 그 폴더에서 직접 고치는 카드를 lease 없이 지울 위험이 있다. 재생성은 네 경로가 함께 쓰는 `presentWorktree`를 바꿔야 한다.
  - Goal이 끝날 때의 정리는 그대로 한다. 남은 폴더 수는 sweep span으로 보고 다시 정한다.
- 측정은 span으로만 한다. 새 metric 모듈은 만들지 않는다.
  - 기존 `tools/profile` OTLP 수집기는 span을 읽고 metric을 버린다. 로컬 수집기가 문자열 속성을 버리므로 크기와 개수는 숫자 속성으로 달고, reason은 경고 로그에 남긴다.
- G4의 범위를 줄인다: "이 단계가 다루는 실패 원인"의 표(설계 문서 B3)만 처리를 정한다. provider 오류 분류 변경은 Non-Goals로 옮긴다.
- 0.0.17 fixture는 태그 `0.0.17`의 코드로 한 번 만들고 SQL dump만 커밋한다. 만드는 스크립트는 커밋하지 않고 dump 머리 주석에 방법을 적는다.

## Workflow 정상화 4단계: owner 엔진의 깨움과 메모리 수명 (2026-10-29)

- 설계 문서 `docs/designs/workflow-normalization.md`의 Step 4(B1–B3)를 구현했다. 아래는 구현하며 바꾼 것과 잰 값이다.
- 기준선은 개발 앱 대신 엔진 테스트로 쟀다. 개발 앱에는 가짜 모델 스위치가 없어 승인 대기를 만들려면 실제 모델 호출이 필요하다. `tests/owner-workflow-engine.test.ts`의 새 테스트를 고치기 전 엔진에서 돌렸다.
  - 승인처럼 deferred를 기다리는 실행에 호출자가 붙어 있으면, TestClock 10분 동안 workflow 본문이 31번 돌았다. 기본 schedule(200ms에서 1.5배, 상한 30초)이다. 하루면 약 2,880번이다.
  - deferred가 끝나도 호출자는 schedule의 다음 단계까지 깨어나지 않았다.
  - 완료된 실행이 엔진 Map에 남았다(실행 하나를 끝낸 뒤 다음 실행의 span 속성 `executions`가 1).
  - 결과를 encode하지 못한 실행은 `running`으로 남아, 엔진을 다시 열고 같은 요청을 다시 보내자 본문이 3번 돌았다.
- 고친 뒤: 본문은 10분 동안 10번 돈다(첫 pass와 1, 2, 4 … 256초 단계). 하루면 약 295번이다. deferred가 끝나면 시계를 진행하지 않아도 호출자가 돌아온다. 완료된 실행은 Map에서 빠진다. encode 실패는 결함 결과로 완료되어 다시 돌지 않는다.
- 바꾼 것:
  - pass의 scope를 실행마다 하나로 재사용하지 않고 pass마다 새로 만들며, 엔진 scope에 묶지 않는다. 라이브러리의 두 엔진이 이렇게 한다. 재사용하면 replay마다 등록한 `Workflow.addFinalizer`가 쌓여 완료 때 여러 번 돈다. 엔진 scope에 묶으면 대기로 끝난 pass의 scope가 엔진이 닫힐 때까지 남는다. activity scope도 같다.
  - 부모 wake는 저장소가 아니라 지금처럼 엔진 Map에서 찾는다. 등록이 대기 중인 실행을 모두 resume하므로 등록된 workflow의 대기 중인 부모는 Map에 있다. 그래서 그 테스트도 뺐다.
  - interrupt된 실행은 끝난 실행으로 다룬다. 엔진은 pass를 다시 시작하지 않고, 그 실행을 다시 `execute`한 호출자는 interrupt로 끝난다. 새 hook이 interrupt에도 호출자를 깨우므로, 그대로 두면 깨어난 호출자가 실행을 replay해 `suspended`로 되살린다. 승인 취소, provider 재시도 취소, 하위 에이전트 취소의 기존 테스트가 이것을 잡았다.
  - `suspendedRetrySchedule`을 `HumanDecisionExecution`에도 둔다. 답이 카드를 옮길 때까지 호출자가 기다린다. `KanbanCardAttempt`는 `discard`로만 실행되므로 두지 않는다.
  - 엔진 Map의 항목은 `Equal.byReferenceUnsafe`로 참조 비교한다. `HashMap.set`이 바뀌는 값을 구조 비교하면서 라이브러리의 scope와 latch까지 내려가 throw했다.
- 10분 테스트는 1초 단위로 시계를 600번 진행하므로 부하 아래에서 5초를 넘는다. 그 테스트만 timeout을 30초로 둔다.
- 결과: memory-agent 전체 테스트(207 파일)에서 workflow 테스트는 모두 통과한다. 두 번 돌려 매번 다른 2 파일이 native 검색 시작 시간초과(`NativeOwnerFailed: startup-timeout`)로 실패했고, 따로 돌리면 통과한다. `vp check`가 통과한다.

## Workflow 정상화 5단계: run 로그 reader를 쓰기 신호로 깨운다 (2026-10-29)

- 설계 문서 `docs/designs/workflow-normalization.md`의 Step 5를 구현했다. 새 서비스 `RunLogSignals`(`workflow/durable-stream.ts`)가 run id를 싣는 `PubSub`를 가진다. 로그의 append와 close는 transaction이 commit된 뒤 run id를 보낸다. `AgentChat`이 서비스를 읽어 `committedLog`에 넣고, layer는 `layers.ts`의 `stores`에 있다.
- reader는 페이지마다 구독한 뒤 읽는다. 로그 끝이면 그 구독으로 자기 run id를 기다리고, 1초가 지나면 다시 읽는다. 원안(끝에서 구독하고 한 번 더 읽기)은 쓰기가 없을 때 1초에 두 번 읽어서 바꿨다.
- 전: 로그 끝에서 20ms마다 페이지를 읽었다. 10초면 약 500번이다. 후: 쓰기가 없으면 10초에 11번(처음 한 번과 1초마다) 읽는다. 쓰기가 있으면 시계를 기다리지 않고 바로 깨어난다. 둘 다 `src/workflow/durable-stream.test.ts`가 TestClock으로 본다. 횟수는 SQL span의 `db.query.text`로 센다.
- 결과: `vp check`가 통과한다. memory-agent 전체 테스트는 기계 부하 평균 25에서 돌아 17 파일이 native 검색 시작 시간초과(`NativeOwnerFailed: startup-timeout`)로 실패했다. 그 17 파일은 `--maxWorkers=2`로 따로 돌리면 모두 통과한다.

## Workflow 정상화 6단계: `Workflows`의 세션 key lock을 뺀다 (2026-10-29)

- 설계 문서 `docs/designs/workflow-normalization.md`의 Step 6(결정 6)을 구현했다. `Workflows`의 쓰기는 이제 `persisted(sql.withTransaction(effect))`로만 감싼다. 감싸는 함수 이름은 lock이 없으므로 `locked`에서 `transacted`로 바꾸고, 쓰지 않게 된 session id 인자를 뺐다.
- 앱은 SQLite 연결 하나를 쓰고, transaction은 commit이나 rollback까지 그 연결의 semaphore를 쥔다(`db/sql-client.ts`). 그래서 같은 세션의 쓰기는 key lock 없이도 하나씩 돈다. 동시 갱신 24개가 version을 잃지 않는 기존 테스트가 그대로 통과한다.
- 전: 한 fiber가 transaction을 연 뒤 `Workflows`를 부르고, 그 사이 다른 fiber가 같은 세션의 `Workflows`를 부르면 교착했다. 뒤의 fiber는 key lock을 쥐고 연결을 기다리고, 앞의 fiber는 연결을 쥐고 key lock을 기다린다. `tests/workflow/state.test.ts`의 새 테스트가 고치기 전 코드에서 2초 timeout으로 실패했다. 후: 같은 테스트가 통과한다.
- `keyedSerialLimit` 모듈은 남긴다. 하위 에이전트 메시지와 `AgentChat`이 쓴다.
- 결과: `vp check`가 통과한다. memory-agent 전체 테스트(207 파일)가 모두 통과한다. 0.0.17 업그레이드 테스트의 기대 실패 2개는 7단계에서 뒤집는다.

## Workflow 정상화 7단계 A: Goal 상태 전이를 한 곳에 모은다 (2026-10-29)

- 설계 문서 `docs/designs/workflow-normalization.md`의 Step 7 중 결정 1(D1)의 전이 함수를 구현했다. 새 모듈 `workflow/goal-transitions.ts`가 Goal 상태, 모순, 사건, 전이를 가진다. `Workflows`의 phase·Goal·Plan status 변경과 `evaluateWorkflowAction`의 판정이 이 전이를 부른다. 시작 검사(B)는 다음 커밋이다.
- 구현하며 정한 것:
  - 상태와 사건은 `Data.TaggedEnum`이다. 저장하지 않는 값이라 Schema가 필요 없다. 전이는 사건마다 `Match.valueTags`로 아홉 상태를 모두 적는 객체(`goalTransitions`)다. 빠진 쌍은 타입 오류다. 거절 이유가 없는 사건은 결과 타입에 `Refused`가 없다.
  - 전이는 저장된 상태 전체가 아니라 `Standing`(phase, Goal의 status·검증 통과·근거, Plan의 status·현재 버전 여부·step 완료·근거·검증)을 받고 돌려준다. 산출물 내용(버전, 근거, 검증 기록)은 지금처럼 메서드가 만든다.
  - Goal 없이 Plan만 있는 저장 상태는 `NoGoal`로 읽는다. 지금 코드가 만들 수 있다.
  - R1은 phase가 `execute`일 때만 모순이다. Goal이 완료됐고 phase가 `verify`인 상태는 완료 기록 직전에 정상으로 지난다.
  - 그 밖의 모순(Goal `draft`인데 현재 버전 Plan이 `executing`)은 phase를 `goal`로, Plan을 `ready`로 고친다. Plan을 그대로 두면 고친 상태가 다시 모순이다.
  - 실행 중 decode가 모순을 내면 `Refused{state_reconciled}` 대신 고친 상태를 저장하고 그 상태에서 전이한다. ledger에는 `(state reconciled)`를 남긴다. 사용자가 같은 요청을 다시 보낼 필요가 없다. 그래서 `WorkflowActionReason`에 `state_reconciled`를 더하지 않는다.
  - 화면의 `display`(`card_reclassifying`)는 전이가 아니라 상태 응답이 계산한다. 화면만 쓰는 값이다.
  - 사건 이름은 `GoalPaused`·`GoalResumed`·`GoalStopped`다.
- 전이를 새 세션에서 모두 훑는 테스트(`goal-transitions.test.ts`)가 찾아 고친 규칙:
  - 닫힌 Plan에서 verify run이 끝나면 phase가 `execute`로 가서 R1이 생겼다. 끝난 run의 verify 분기는 Plan이 `completed`·`closed`면 건너뛴다.
  - 완료·실패한 Goal을 progress 기록이 다시 열었다. status를 바꾸는 기록은 `goal_terminal`로 거절한다.
  - 사용자가 멈춘 Goal을 그 뒤 끝난 run이 완료했다. `Stopped`에서 `RunFinished`는 바꾸는 것이 없다.
  - `Stopped`·`Completed`에서 실행 승인은 `goal_terminal`로 거절한다. `completed` phase에서 Goal을 고치면 phase는 `goal`로 간다.
  - Goal이 `draft`인데 현재 버전 Plan을 `executing`으로 기록하면 `goal_not_active`로 거절한다.
- 같은 테스트가 도달한 상태와 상태별 사건 결과를 `docs/goal-transitions.md`로 만든다. 전이를 바꾸면 그 파일의 diff를 리뷰한다. 표는 formatter가 열을 다시 맞춰 snapshot과 어긋나므로 목록으로 만든다.
- 칸반 세션의 reconcile 동작(모순이면 로그만)은 바꾸지 않았다.
- 결과: `vp check`가 통과한다. memory-agent 전체 테스트(208 파일)가 통과한다. 0.0.17 업그레이드 테스트의 기대 실패 2개는 B에서 뒤집는다.

## Workflow 정상화 7단계 B: 앱 시작 검사 (2026-10-29)

- 설계 문서 `docs/designs/workflow-normalization.md`의 Step 7 중 `WorkflowStartup`을 구현했다. owner 엔진의 `make`가 이 서비스를 읽으므로, workflow 등록이 대기 중인 실행을 resume하기 전에 검사가 끝난다.
- 검사 순서: 저장된 Goal 상태의 모순을 고친다(`Workflows.checkAll`) → 세션 실행 상태가 `ready`·`retrying`인데 Goal이 `Running`이 아닌 세션을 찾는다 → 둘을 합친 세션을 `stopped{state_reconciled}`로 둔다 → 남은 `accepted` 새 Goal 요청을 정산한다. 숫자는 span `WorkflowStartup.check`의 속성(`repaired`, `halted`, `settled`)이다.
- `checkAll`은 모순만 고친다. 오래된 phase는 지금처럼 다음 turn의 reconcile이 고친다.
- 검사가 실패하면 오류 로그를 남기고 앱은 시작한다. 세션은 이전 버전이 둔 그대로다.
- 화면은 `stopped{state_reconciled}`인 세션에 "앱이 상태를 고쳤어요" 알림을 마지막 run의 결과보다 먼저 보인다. 사용자 turn이 시작되면 실행 상태를 `idle`로 지운다. R1 세션처럼 Goal이 끝나 `start`가 실행 상태를 쓰지 않는 세션에서도 알림이 남지 않게 하려는 것이다. 자동 continuation은 지우지 않는다.
- 결과: 0.0.17 업그레이드 테스트의 기대 실패 2개가 통과로 뒤집혔다. 재시작 뒤의 `accepted` 요청은 `rejected{run_outcome_uncertain}`이고, R1·R2 세션은 각각 `completed`·`verify`로 고쳐져 `stopped{state_reconciled}`다.
- 0.0.17의 `kind` 실행 상태를 읽는 provider retry 테스트는 Goal 없는 세션의 `ready` 실행을 썼다. 시작 검사가 그 실행을 멈추므로, fixture에 실행 중인 Goal과 Plan을 더했다.

## Workflow 정상화 7단계 C: 칸반 Goal 수정 표시와 새 Goal 요청 경로 (2026-10-29)

- 상태 응답(`SessionRunState`)에 `display`를 더했다. 값은 `card_reclassifying`이나 null이다. Goal 상태가 `GoalChanged`이고 세션의 Goal이 활성 칸반이면 `Workflows.display`가 `card_reclassifying`을 돌려주고, 패널은 "Goal이 바뀌어 카드를 다시 분류하는 중이에요."를 보인다.
- 설계의 `display`에 있던 `state_reconciled`는 넣지 않았다. 같은 문구를 실행 알림(B)이 이미 보인다. 두 곳에 보이면 같은 말을 두 번 한다.
- 도구 결과의 새 Goal 거절 reason을 위한 전용 문구는 만들지 않았다. 앱은 도구 결과를 일반 카드로 보이고, 모델이 거절 이유를 사용자에게 전한다. 도구 하나를 위한 렌더러는 이 단계의 목표(Goal이 끝까지 넘어감) 밖이다.
- G1의 경로 확인: 재시작 뒤 시작 검사가 `accepted` 요청을 `rejected{run_outcome_uncertain}`으로 정산하고, 그 세션의 다음 run이 새 Goal을 다시 요청하면 받아들여진다. 전에는 정산되지 않은 요청이 남아 다음 요청이 `transition_pending`으로 막혔다. 칸반 Goal을 고치면 phase가 `execute`로 남고 `display`가 `card_reclassifying`이다. 도구 호출 때의 거절과 이미 `accepted`인 요청의 적용은 기존 테스트가 덮어 더하지 않았다.

## Workflow 정상화 8단계: 사람 결정 요청을 occasion과 사실로 나눈다 (2026-10-29)

- 설계의 D3를 구현했다. 사람 결정 요청의 payload는 `{ sessionId, goalInstanceId, cardId, key }`뿐이다. `key`는 `DecisionOccasion`(무엇 때문에 묻는지)에서 만든다. 전에는 payload에 `kind`와 `createdAt`이 들어 있어, 같은 occasion을 다시 물으면 payload가 달라 `execution_conflict`가 나거나 처음 본 사실이 그대로 남았다.
- 묻는 순간 본 사실(`DecisionKind`)은 새 테이블 `human_decision_facts(execution_id, seq, kind_json, observed_at)`에 둔다. 첫 요청은 admission과 같은 트랜잭션에서 `seq` 1을 쓴다. 같은 occasion을 다시 물으면 사실 JSON이 달라졌고 요청이 아직 대기 중일 때만 다음 `seq`를 더한다. 답했거나 닫힌 요청에는 더하지 않는다.
- 답은 화면이 본 `factsSeq`를 함께 보낸다. 대기 중인 요청의 최신 `seq`와 다르면 `facts_changed`(409)로 거절하고, 화면은 결정 목록을 다시 읽는다. 이미 답한 요청은 같은 답이면 받아들이는 기존 규칙을 따르고 `factsSeq`를 보지 않는다. 답은 한 번 기록되면 바뀌지 않기 때문이다.
- 요청 응답에 `factsSeq`와 `factsChanged`(`seq` > 1)를 더했다. 화면은 `factsChanged`일 때 "처음 물은 뒤 상황이 바뀌어 최신 내용으로 보여요."를 보인다.
- `DecisionOccasion`은 저장하지 않는 값이라 `Data.TaggedEnum`이다. `DecisionAsked`는 같은 tag의 occasion과 kind만 짝지을 수 있는 mapped union이라 tag가 다른 짝은 컴파일 오류다. `occasionKey`는 모듈 밖에 내보내지 않는다. key 문자열은 0.0.17과 같다.
- 0.0.17 행은 마이그레이션(`humanDecisionFactsMigration` + `migrateHumanDecisionRows`)이 옮긴다. payload의 `kind`와 `createdAt`을 `seq` 1 행과 `created_at`으로 옮기고 payload를 새 형태로 다시 encode한다. 답한 요청과 닫힌 요청도 옮긴다. 이력이 같은 decoder로 읽혀야 하기 때문이다. decode하지 못하는 행은 그대로 두고 개수만 경고한다. 앱은 이미 그런 행을 건너뛴다.
- `DecisionKind`와 payload Schema는 `kanban/human-decision-schema.ts`로 옮겼다. `db/database.ts`가 마이그레이션을 import하고 worker bundle도 `db/database.ts`를 import하므로, 마이그레이션이 결정 서비스 전체를 끌어오지 않게 하려는 것이다.
- 7단계 C 뒤 전체 suite에서 실패 3개(native search `startup-timeout` 2개, `scheduler.test` import 5초 timeout 1개)가 있었다. 셋 다 `--maxWorkers=2`로 따로 돌리면 통과해 부하에 따른 flaky로 보았다.

## Workflow 정상화 9단계: 끝난 Goal의 카드 worktree를 정리한다 (2026-10-29)

- 설계의 F(G7)를 구현했다. `CardWorkspaceJanitor`(`kanban/workspace-janitor.ts`)가 정리를 맡고, git 명령은 `CardWorktrees`를 통해서만 부른다. 모든 카드 worktree는 `settle`로 지워서, 커밋하지 않은 작업은 카드 브랜치에 snapshot으로 남는다. janitor는 브랜치를 지우지 않는다.
- Goal이 "끝났다"는 것은 보드가 멈췄고 Plan이 닫혔거나 대화가 다른 Goal instance로 넘어갔다는 뜻이다. 설계의 W2는 Goal이 활성이 아니면 delivery 뒤에 정리했는데, `stopSession`도 보드를 멈추므로 대화를 지울 때 실행 중이던 카드의 폴더가 지워진다. 대화를 지울 때 디스크를 그대로 둔다는 결정(2026-10-25)과 어긋나서, delivery 뒤 정리(`settleDelivered`)와 시작 sweep도 끝난 Goal에만 적용한다.
- `settleGoal`은 오케스트레이터 `tick`의 두 분기(닫힌 Plan, 새 Goal로 넘어감)에서 부른다. 폴더가 남은 카드는 상태와 상관없이 `Cancelled`로 정리한다. 새 Goal로 넘어간 뒤에는 이전 Plan의 카드 상태가 없고, 브랜치를 남기면 작업을 잃지 않는다. `Done` 카드의 폴더는 통합 때 이미 지워진다.
- `settleDelivered`는 카드를 정리한 뒤 Goal 폴더가 비었으면 그것도 지운다. 그래서 attempt가 쥐고 있던 카드의 부모 폴더가 다음 시작을 기다리지 않는다.
- W3: `Done`인데 커밋하지 않은 변경이 남은 worktree는 `WorktreeDirty`로 실패하지 않고, snapshot 커밋 뒤 폴더를 지우고 카드 브랜치를 남긴다(`branchKept: true`).
- `CardWorktrees`에 더한 메서드는 설계의 `registered(repository)`, `removeGoalCheckout(goal)` 대신 `goalFolders`, `goalFolder(goalInstanceId)`, `removeGoalFolder(goal)`, `staleWorktrees(projectRoot)`, `prune(projectRoot)`이다. janitor는 Goal id와 project root만 알고, worktree 위치와 저장소 경로는 git 구현이 계속 쥔다. 실패 `operation`에 `list`, `remove_goal_folder`, `prune`을 더했다.
- `.goal` checkout은 카드 lease처럼 메모리 표시를 둔다. Plan이 닫히거나 새 Goal로 넘어갈 때 Goal-level check가 그 checkout에서 돌고 있을 수 있어서, `removeGoalFolder`는 check가 쥔 checkout을 지우지 않고 폴더도 남긴다. 그 checkout은 scope가 닫힐 때 지워진다.
- 빈 Goal 폴더 지우기: Node의 `fs.rm`은 빈 디렉터리도 `recursive` 없이는 지우지 못한다. 그래서 checkout 키 아래에서 디렉터리가 비었는지 읽고, 비었을 때만 지운다.
- 시작 sweep은 janitor layer가 만들어질 때 돈다. layer는 card queue worker와 오케스트레이터 아래에 있어서, 어떤 카드도 시작하기 전이고 어떤 보드도 복구하기 전이다. 동작은 상수 `sweepMode = "report"`다. 판정은 다음과 같다.
  - DB에 없는 Goal의 폴더는 건너뛴다(다른 설치본, 지운 대화).
  - 멈췄지만 끝나지 않은 Goal(삭제가 막힌 대화)과 대화가 이미 다른 Goal로 넘어간 실행 중 보드는 건너뛴다. 뒤의 것은 그 보드의 다음 look이 정리한다.
  - 실행 중인 보드에서는 pending attempt가 있거나 Plan에 끝나지 않은 카드로 남은 폴더를 쓰는 중으로 본다. `done` 카드는 `Done`, Plan에서 빠진 카드는 `Cancelled`로 정리 대상이다.
  - 폴더가 없는 git worktree 등록은 DB에 있는 Goal과 실행 중인 보드의 저장소에서만 찾는다. 폴더까지 통째로 사라진 멈춘 Goal의 등록은 찾지 못한다. 폴더가 없으니 디스크를 쓰지 않는다.
- 기록은 sweep span의 숫자 속성(`found`, `orphaned`, `cleaned`, `skipped`)과 판정마다 경고 로그(goalInstanceId, cardId, 판정)다. `delete` 판정은 테스트가 `sweep("delete")`로 확인한다.
- 앞 단계(5·7·8)의 커밋이 `vp run memory-agent#typecheck`의 Effect 진단(lazy Effect 서비스 메서드, 테스트의 `JSON.stringify`, async 테스트, 테스트의 `Effect.provide(layer)`)을 남겼다. `vp check`는 이 진단을 돌리지 않는다. 9단계 전에 따로 고쳤다(`fcb7e8b7`).

## Workflow 정상화 10단계: 기록 확인 (2026-10-29)

- 설계의 Step 10대로 기록을 확인했다. Step 1의 기준선(본문 실행 횟수, 엔진 Map, encode 실패)은 4단계 항목에 있다. 시작 검사가 실제 DB에서 고친 세션 수는 없어서 이번에 쟀다.
- 로컬 DB(`~/.context-generactive-agent/agent.db`)를 `sqlite3 -readonly`의 `.backup`으로 복사하고, 복사본에 `WorkflowStartup.layer`와 `Database.layer`만 올려 시작 검사를 돌렸다. 원본은 열지 않았다. 복사본은 schema 72였고 `session_workflows` 55행, owner 실행 73행이다.
- 마이그레이션 73–75가 경고 없이 지나갔다. 사람 결정 실행 15개는 모두 새 payload로 바뀌고 `human_decision_facts`에 `seq` 1 행 15개가 생겼다. 결정 실행의 `created_at`은 모두 채워졌다. 나머지 실행 58개는 마이그레이션 주석대로 `created_at`·`updated_at`이 NULL이다.
- 시작 검사 결과는 `repaired` 6, `halted` 0, `settled` 0이다. 설계가 예상한 "끝으로 갈 수 없는 세션 6개"와 같다. 6개 모두 `stopped{state_reconciled}`이고, R1 세션 3개는 phase `completed`로, R2 세션 3개는 `verify`로 고쳐졌다. 남은 `accepted` 새 Goal 요청은 없었다.
- 시작 sweep은 복사본에서 돌리지 않았다. sweep은 실제 worktree 위치와 git 저장소를 읽으므로 복사본 DB로는 판정이 실제 디스크와 맞지 않는다. 앱을 다음에 시작할 때 `report` 모드의 경고 로그로 본다.

## 카드 worktree 시작 sweep을 처음부터 지우기 모드로 둔다 (2026-10-29)

- 9단계의 시작 sweep은 첫 릴리즈에 `report`로 판정만 기록하고, 기록을 본 뒤 `delete`로 바꾸기로 했었다. 첫 릴리즈부터 `sweepMode = "delete"`로 둔다.
- 기다려도 볼 기록이 없다. 칸반을 실제로 돌린 사용자는 사실상 한 명이다. 로컬 데이터를 읽기만 하며 sweep 판정을 대 보니 지울 대상이 0개였다.
  - worktree 위치(`~/.context-generactive-agent-worktrees`)에는 Goal 폴더 하나(카드 3개, 12K)만 있다. 다른 세션이 2026-10-18에 돌린 smoke test가 남긴 것이고, 원본 저장소가 없고 DB에도 없다. sweep은 DB에 없는 Goal을 건너뛰므로 어느 모드든 남는다.
  - DB의 칸반 Goal 하나는 멈췄고 폴더가 없다. 그 저장소에는 worktree 위치 아래 등록과 `ctx/card/*` 브랜치가 없다.
- 지우기가 틀려도 잃는 것은 폴더와 설치한 의존성이다. sweep은 어떤 카드도 시작하기 전에 돌고, 커밋하지 않은 작업은 카드 브랜치에 snapshot으로 남기며 브랜치는 지우지 않는다.
- `report`는 남긴다. 판정이 틀린 것을 보면 상수 하나로 되돌린다.

## 가져오기 worker의 쓰기 잠금이 이벤트 루프를 막지 않게 한다 (2026-10-29)

- 증상: 개발 앱에서 답변을 스트리밍하는 동안 "답변이 아직 진행 중이에요 / 다시 연결"이 자주 떴다. 백엔드 로그에는 `database is locked`, `Run log delivery failed`, `Bound run delivery failed (run_record_failed)`가 남았다.
- 원인: 가져오기 worker는 같은 DB에 자기 연결을 열고 쓴다(2026-09-16 결정). 그 연결이 쓰기 잠금을 쥔 동안 메인 연결의 동기 `BEGIN IMMEDIATE`가 `busy_timeout`(5초)만큼 이벤트 루프를 멈췄고, 5초를 넘기면 실패했다.
  - span으로 본 것: 앱 transaction 안의 SQL은 0–2ms인데 transaction은 1.5–5.2초였다. 5.2초에 끝난 7개는 오류였다. 모두 가져오기 회차(약 4분 30초, 노드 8,334개) 안이었다. DB를 3일 만에 열어 밀린 기록이 많았다.
  - worker는 기록을 항목 200개씩 썼지만, 실제 DB에서 200개 묶음의 글자 수는 평균 253KB, 최대 2.4MB였다(1MB 넘는 묶음 24개). trigram 색인 비용은 글자 수를 따른다.
- 고친 것:
  - 메인 연결은 SQLite 안에서 기다리지 않는다(`busy_timeout = 0`). `BEGIN IMMEDIATE`와 트랜잭션 밖의 statement가 잠금으로 실패하면 sleep한 뒤 다시 시도한다(5ms부터 늘려 최대 25ms 간격, jitter로 30ms 안쪽, 30초까지). 실패한 시도는 잠금만 보고 끝나서 자주 물어도 스레드를 거의 쓰지 않는다. 둘 다 실패할 때 바꾼 것이 없다. 트랜잭션 안의 statement와 여러 문장 스크립트는 다시 시도하지 않는다. `busy_timeout = 5000`은 열 때의 마이그레이션에만 쓴다.
  - node:sqlite 오류는 결과 코드를 `errcode`에 싣는데 Effect의 `classifySqliteError`는 `code`·`errno`만 읽는다. 그래서 잠금 대기가 `UnknownError`였다. client가 `errcode`의 `SQLITE_BUSY`를 `LockTimeoutError`로 분류한다.
  - worker는 조각을 항목 수 대신 글자 수로 자른다. `Sink.reduceWhile`로 항목을 담다가 256K에 닿으면 닫고, `Stream.transduce`로 흘려 조각마다 쓴다. 고정 개수 200은 뺐다. 항목 하나는 쪼개지 않는다. 항목마다 값을 바인딩한 한 행 INSERT라 조각 크기는 SQL 문장과 무관하다. Effect SQL의 `Statement.stream`은 읽은 행을 Stream으로 받는 쪽이고 스트리밍 쓰기는 없다. SQLite는 쓰는 쪽이 하나라, 쓰기를 흘려도 한 트랜잭션 안이면 그동안 잠금을 쥔다. 잠금 시간을 정하는 것은 트랜잭션 경계다.
  - worker는 조각을 서버가 준 차례 안에서만 쓴다(`imports/write-turns.ts`, RPC `WriteTurns`·`Turn`). 두 연결 사이에는 대기열이 없다. SQLite 잠금은 줄을 세우지 않고, 기다리는 쪽은 다시 묻기만 하니 순서도 우선순위도 없다. 처음 안은 조각 사이에 `Effect.yieldNow`만 두었다. 그러면 긴 대화 하나를 쓰는 동안 다음 조각이 바로 잠금을 다시 잡아, 메인의 쓰기가 그 틈에 걸릴 일이 드물었다. 기다리는 쓰기는 연결 임대를 쥐고 있어(`makeSqliteAcquirers`는 statement·트랜잭션 scope 동안 permit을 쥔다) 메인의 읽기도 그 뒤에 줄을 섰다.
    - 그래서 조각은 먼저 서버에 차례를 청한다. 서버는 자기 연결을 `sql.reserve`로 쥐고 `Turn`을 부르고, worker는 조각을 다 쓴 뒤에 `Turn`을 돌려준다. 서버의 statement와 조각이 같은 semaphore에서 FIFO로 줄을 서므로 두 연결이 잠금을 두고 서로 기다리지 않는다. 서버의 쓰기는 길어야 앞선 조각 하나만큼 기다린다. 조각을 쓰는 동안 서버의 읽기도 기다린다.
    - 가져오기는 INSERT만 해서(`nodes`는 불변) 서버의 쓰기와 의미상 충돌하지 않는다. 그래서 어느 조각 사이에서 양보해도 결과가 같고, 우선순위 없이 FIFO면 된다. 조각마다 `imported_nodes` 표시가 같은 트랜잭션에 들고, 다음 조각은 이어 쓸 자리를 세션에서 다시 읽는다.
    - 30초 안에 차례를 받지 못한 조각은 그냥 쓴다. 그때는 SQLite 잠금이 두 연결을 가르고 순서만 잃는다. 대화마다 한 번인 cursor·제목·보관 같은 작은 쓰기는 차례 없이 쓰고 잠금이 겹치면 다시 시도한다.
    - RPC 동시 요청 수를 4에서 8로 올렸다. pass 동안 `Run`과 `WriteTurns`가 둘을 계속 쥐고, 서버가 연결을 쥔 채 부르는 `Turn`은 빈자리를 기다리면 안 된다.
    - 버린 안: 조각마다 정해진 시간 쉬기. 메인이 묻는 간격보다 길게 쉬면 메인이 틈을 잡지만, 메인 타이머가 늦으면 놓치고, 기다리는 쪽이 없어도 매번 쉰다.
- 버린 안:
  - 쓰기를 RPC로 메인 연결에 맡기기: 잠금 충돌은 없어지지만, 가져오기 CPU의 80%인 SQLite 쓰기(그중 71%가 FTS trigram 트리거)가 메인 스레드로 돌아온다. 2.4MB 조각이면 메인 스레드가 몇 초 멈춘다.
  - connection pool: SQLite는 한 파일에 쓰는 쪽이 한 번에 하나이고, `DatabaseSync`는 동기 API라 메인 스레드의 연결을 늘려도 대기는 그대로 스레드를 막는다. pool이 돕는 것은 worker thread의 읽기 연결뿐이다.
  - 읽기 전용 연결 분리(보류): 읽기 전용 연결은 쓰기 잠금을 잡지 않아 이벤트 루프를 막지 않고, 기다리는 쓰기 뒤에 읽기가 줄 서는 것을 푼다. 하지만 로그에 남은 실패는 쓰기였다. `SqlClient`는 트랜잭션 밖 statement를 acquirer 하나로 받아 읽기와 쓰기를 가르지 않으므로, 나누려면 읽기 서비스를 따로 두고 호출부를 옮겨야 한다. 쓰기를 읽기 서비스로 보내도 타입이 막지 못한다. 쓰기 대기가 짧아진 뒤에도 읽기가 막히면 다시 본다.
- 확인: `sql-client.test.ts`의 새 테스트는 다른 연결이 쓰기 잠금을 쥔 동안 statement와 transaction이 기다리고, 그동안 300ms sleep이 2초 안에 끝나며, 잠금이 풀리면 둘 다 쓰는지 본다. memory-agent 전체 테스트에서 3 파일(git worktree 5초 timeout, merge queue, native search `startup-timeout`)이 실패했고, `--maxWorkers=2`로 따로 돌리면 통과했다. 개발 서버가 같이 돌고 있었다.
- 조각 하나가 실제로 잠금을 얼마나 쥐는지는 재지 못했다. worker는 span을 내보내지 않는다.

## 읽기 전용 워크플로 단계에 기억 도구를 더 준다 (2026-10-29)

- 사용자 요청: 읽기 전용 단계에도 기억·근거 도구를 연다. 지금까지 Plan·Verify·completed 단계의 기억 도구는 `find_memory`·`read_evidence`·`trace_evidence`뿐이었다. 여기에 `read_tool_result`와 `use_promoted_memory`를 더한다.
- `read_tool_result`는 읽기 도구다(`builtinToolEffects`). compaction이 줄인 도구 결과에 "full result: read_tool_result ID …"를 적는데, 읽기 전용 단계에는 이 도구가 없어서 원문을 읽을 수 없었다.
- `use_promoted_memory`는 답에 쓴 promoted memory를 기록할 뿐 프로젝트 파일을 바꾸지 않는다. 없으면 이 단계에서 `find_memory`로 찾아 쓴 기억의 사용이 남지 않는다.
- `promote_memory_candidate`는 계속 주지 않는다. 사용자가 고른 문구를 프로젝트 기억으로 저장하는 쓰기다.

## 페이지의 세션 Atom 묶음을 페이지 수명 동안 쥔다 (2026-10-29)

- 증상: 추론 중이나 답이 오는 중에 채팅 화면이 깜빡였다. 대화 전체가 다시 그려지는 것처럼 보였다.
- 근거: 개발 서버 span에서 Goal run 하나(19:11:00–19:11:30) 동안 페이지가 `chatSnapshot`과 run 로그 join을 12번, 짧게는 200–300ms마다 다시 불렀다. 그 동안 세션 lease는 한 holder가 19:10:16부터 계속 쥐고 있었고 HMR 대상 파일도 바뀌지 않았다.
- 원인: `chatSessions`·`btwThreads`는 `Atom.family`로 `{ state, open, send, … }` 묶음을 돌려줬다. `Atom.family`는 만든 값을 WeakRef로만 쥔다. 훅은 렌더마다 묶음을 꺼내 쓰고 버리므로 묶음을 쥐는 곳이 없었다. 스트리밍 중 GC가 돌면 다음 렌더가 새 묶음을 받았다. 새 `state`는 비어 있어 대화가 사라지고, 새 `open`은 effect를 다시 돌려 snapshot과 join으로 run을 처음부터 다시 그렸다. 그때마다 Streamdown이 글자 fade를 다시 걸었다. 버려진 묶음의 keepAlive `state`는 registry에 남아 메모리도 샜다. `node --expose-gc`에서 GC 한 번 뒤 같은 id가 다른 묶음을 돌려주는 것을 확인했다.
- 결정: 묶음은 `api/kept-atom-groups.ts`의 `keptAtomGroups`가 키별로 페이지 수명 동안 강하게 쥔다. 묶음 안의 `state`가 이미 keepAlive라 수명이 같다. 열어 본 세션 수만큼만 남는다.
- 버린 안: 훅에서 `useMemo`로 묶음을 쥐기. 마운트된 동안은 막지만, 다시 마운트할 때 새 keepAlive `state`가 생겨 앞의 것이 registry에 남는다. 묶음을 Atom 하나씩의 family로 쪼개기. Effect 방식에 더 맞지만 두 훅과 테스트의 모양이 바뀌고, 쥐는 곳이 registry와 React 훅에 흩어진다.

## 기본으로 thinking하는 Anthropic 모델에도 추론 요약을 요청한다 (2026-10-29)

- 증상: Goal 실행 중 "추론 중"을 펼쳐도 내용이 비어 있었다.
- 근거: 오늘 run 로그에서 `claude-opus-5-5` run(16:55)은 추론 글자가 있었고, 그 뒤 `claude-opus-5` run들은 추론 블록마다 `REASONING_MESSAGE_CONTENT`가 하나뿐이고 `delta`가 빈 문자열이었다.
- 원인: 2026-10-13 결정은 thinking을 끌 수 없는 Opus 5.5·Fable 5.1에만 `display: "summarized"`를 보냈다. Opus 5는 `thinking`을 보내지 않아도 adaptive thinking으로 돌고, 표시 기본값이 `"omitted"`라 빈 thinking 블록이 온다.
- 결정: 요청이 말하지 않아도 thinking하는 모델(Opus 5, Sonnet 5·5.5, Haiku 5.5, Fable 5)에는 `thinking: { type: "adaptive", display: "summarized" }`를 보낸다. 이 모델들은 이미 adaptive로 돌기 때문에 바뀌는 것은 보이는 내용뿐이다. `block_binding`과 그 베타는 계속 Opus 5.5·Fable 5.1에만 보낸다.
- 그대로 둔 것: Opus 4.8·4.7은 `thinking`을 보내지 않으면 thinking하지 않는다. adaptive를 보내면 동작과 비용이 바뀌므로 보내지 않는다.

## MCP 서버 OAuth 인증 (2026-10-29)

- 사용자 요청: 인증이 붙은 MCP 서버를 쓸 수 있게 한다. 범위는 MCP 인가 스펙 전체다(사용자 결정).
- HTTP 서버가 401을 주면 SDK의 `auth()`로 스펙 흐름을 따른다. 보호 리소스 메타데이터(RFC 9728)와 인가 서버 메타데이터(RFC 8414)를 찾고, PKCE S256, `resource` 지시자(RFC 8707), `iss` 검증(RFC 9207), refresh를 쓴다. 인가 서버가 ES256 DPoP를 알리면 DPoP(RFC 9449)로 토큰을 묶는다. 403 `insufficient_scope`는 step-up으로 다룬다.
- 클라이언트: `clientId`가 없으면 앱이 스스로 등록한다. 인가 서버가 Client ID Metadata Document를 지원하고 `clientMetadataUrl`이 있으면 그 URL이 client id다. 아니면 동적 등록(RFC 7591)을 한다. `clientId`를 적으면 미리 등록한 클라이언트를 쓰고, `clientSecret` 또는 `privateKey`(private_key_jwt, RFC 7523)로 증명한다. `grant: "client_credentials"`는 사람 없이 앱 자신으로 토큰을 받는다.
- `oauth`가 없는 HTTP 서버도 `Authorization` 헤더를 적지 않았으면 자동 등록과 사람 로그인으로 다룬다. 서버가 401을 주기 전에는 아무것도 하지 않는다. 헤더에 `Authorization`을 적은 서버는 그 헤더만 쓴다.
- 로그인은 설정 화면에서 사람이 시작한다. 브라우저는 루프백 `http://127.0.0.1:<port>/callback`으로 돌아온다. `callbackPort`를 적으면 그 포트를 쓰고, 아니면 매번 빈 포트를 쓴다. 동적 등록한 클라이언트의 redirect URI가 지금 포트와 다르면 다시 등록한다(사용자 결정). 로그인은 5분 안에 끝나야 한다. 로그인 중에는 설정 화면이 2초마다 상태를 다시 읽는다.
- 실행 중의 연결은 브라우저 로그인을 시작하지 않고, 클라이언트를 등록하지도 않는다. refresh token이 없거나 refresh가 안 되면 서버를 "로그인 필요"로 보여 주고 그 서버 없이 실행한다. 로그인, 로그아웃, 신뢰 변경 전까지 그 서버에 다시 묻지 않는다.
- 동시에 온 401은 refresh 한 번으로 처리한다. refresh token을 바꿔 주는 인가 서버에서는 같은 token으로 두 번째 refresh를 하면 실패하기 때문이다. 같은 로그인을 쓰는 연결은 로그인 하나를 함께 쓴다. 공통 서버의 로그인은 모든 프로젝트가 함께 쓴다.
- 저장: 토큰, 등록한 클라이언트, DPoP 키, 서버가 요구한 scope는 서버마다 OS 키체인 항목 하나(`mcp-oauth:<scope>:<프로젝트 id, 공통이면 빈칸>:<서버 이름>`)에 둔다. SQLite에는 두지 않는다. 항목에 URL과 `oauth` 설정의 해시를 같이 적고, 설정이 바뀌면 이전 로그인을 쓰지 않는다. 발견 결과와 PKCE verifier는 메모리에만 둔다. Windows 자격 증명은 하나에 2,560바이트까지라 나눠 저장한다.
- 설정 파일의 비밀(`clientSecret`, `privateKey.key`)은 `${이름}` 참조만 받는다. 값은 연결할 때 앱 환경에서 읽는다.
- step-up: 앱 자신(client_credentials)은 넓힌 scope로 토큰을 다시 받고 호출을 한 번 더 한다. 사람 로그인은 동의가 다시 필요하므로 호출을 실패로 돌려준다. 설정 화면에서 "다시 로그인"하면 넓힌 scope를 요청한다.
- 신뢰를 거두면 그 서버의 로그인도 지운다. 로그아웃하면 저장한 로그인을 지우고 서버에 다시 물어 상태를 보여 준다.
- 하지 않은 것: Enterprise-managed authorization(ID-JAG, Cross-App Access)은 기업 IdP의 ID 토큰이 있어야 해서 넣지 않았다. 앱이 브라우저를 직접 열지 않는다. 설정 화면의 링크로 연다.

## run 로그 reader는 깨어난 뒤 16ms 모아서 읽는다 (2026-10-29)

- 증상: 답변이나 Plan을 쓰는 동안 채팅 화면이 느렸다.
- 원인: 모델은 작은 이벤트를 촘촘히 쓰고, run 로그 reader는 쓰기 신호마다 깨어나 한 페이지를 보냈다. 페이지 하나가 화면 갱신 한 번이라 이벤트 수만큼 다시 그렸다.
- 결정: `sqliteRunLog`의 reader는 열린 로그 끝에서 쓰기 신호를 받은 뒤 `gatherWindow`(16ms, 한 프레임)를 더 기다렸다가 읽는다. 그 사이 쓰인 이벤트는 한 페이지로 간다. 첫 이벤트가 늦어지는 것은 최대 16ms이고, 신호 대기 상한(`signalWait` 1초)은 그대로다.
- 효과는 아직 span으로 재지 않았다. 같은 시기에 고친 깜빡임(세션 Atom 묶음)과 따로 보려면 같은 시나리오로 전후 span을 비교한다.

## 채팅 기록은 세션을 읽은 뒤에만 "새 대화"를 보인다 (2026-10-30)

- 증상: 채팅 화면이 간헐적으로 "새 대화"로 보였다가 다시 대화로 돌아왔다. 보낸 turn이 사라지기도 했다.
- 근거: 개발 서버(로컬 `main` 562e84c3, 세션 Atom 묶음 수정 전) span에서 run 없이 1초 안에 `chatSnapshot`이 여러 번(14:47:52에 8번) 불렸다. `open`이 다시 돌았다는 뜻이다. 그 사이 `AgentChat.start` 세 번(13:32:11, 14:45:33, 14:46:41)이 run을 만들기 전에 interrupted로 끝났고, 그 turn은 `chat_runs`와 `chat_threads`에 남지 않았다. 묶음이 바뀌면 이전 `send` Atom의 구독이 풀려 요청 fiber가 끊긴다. 수정(`keptAtomGroups`)은 PR #43으로 `origin/main`에 있었지만 로컬 `main`이 뒤처져 있었다.
- 결정: `useAgentChat`은 `opened`(세션을 한 번 읽었는지)를 돌려주고, `ChatHistory`는 `opened`일 때만 빈 목록을 "새 대화"로 보인다. 처음 여는 세션이 snapshot을 기다리는 동안, 또는 개발 중 HMR로 Atom 묶음이 새로 생긴 동안 빈 목록을 새 대화로 보이지 않는다.

## run 시작은 요청이 아니라 `AgentChat` 서비스 scope에 속한다 (2026-10-30)

- 증상: 세션 `7e33255a`에서 보낸 첫 메시지가 채팅에 없었다. snapshot이 빈 대화를 돌려줬지만 메모리(`nodes`)에는 그 user turn이 있었다. 같은 날 `8346ac43`의 turn도 같은 식으로 사라졌다.
- 원인: `AgentChat.start`는 user turn을 메모리 node로 먼저 쓰고(`persistUserTurn`), run과 대화 기록은 그 뒤에 만든다. `start`가 HTTP 요청 fiber에서 돌아서, 페이지가 그 사이에 요청을 끊으면(세션 Atom 묶음 교체, 세션 이동, 탭 닫기) turn은 메모리에만 남고 run은 생기지 않았다. span에서 이 시작 단계는 0.6–14초 걸렸고 세 번 interrupted로 끝났다.
- 결정: `start`는 서비스 scope에 fork하고 호출자는 그 fiber를 join한다(`Effect.forkIn(scope)` + `Fiber.join`). 호출자가 끊겨도 run 시작까지 마치고, 이미 시작된 run처럼 서버에서 계속 돈다. 서비스가 닫힐 때만 중단된다. 내부 follow-up도 이미 서비스 scope에서 `start`를 부르므로 동작이 같다.
- 버린 안: 시작 구간을 `Effect.uninterruptible`로 묶기. 서비스 종료도 그 구간이 끝날 때까지 기다리게 된다. 요청 핸들러 layer의 scope에 fork하기. `toWebHandler` 수명이라 서버 종료 때 닫히지 않는다.

## text 단계만 예산을 넘으면 text 결과만 버리고 성공으로 돌려준다 (2026-10-30)

- 증상: 2026-10-22 수정 뒤에도 현재 프로젝트 read가 text 단계에서 2초 예산을 다 써 `budget-exceeded`로 전체 실패했다. 실제 규모 사본 기준(docs/memory-search-measurements.md S2): 258 read 중 91 실패, 전부 text 단계였고 find 질의는 5~7%, interpret 55%, recall 76%가 실패했다.
- 선택지: A. 실패를 그대로 둔다. B. text 단계만 시간 상한을 두고, 넘으면 그때까지의 text 결과를 버리고(`textUnavailable=true`) 벡터·morph·coverage는 같은 스냅샷에서 계속해 성공으로 돌려준다.
- 측정: B를 넣은 빌드에서 같은 질의의 실패가 91→3, 읽기 캐시(S7)까지 넣으면 0이 됐다. 관련성 세트(S3)에서 실패는 0점이므로, B는 결과를 받게 해서 find MRR 0.169→0.231, Recall@12 0.295→0.380, recall MRR 0.040→0.090, Recall@16 0.066→0.170로 올렸다. A로 두면 이 개선이 없다.
- 결정: B를 채택한다. 2026-10-30에 사용자가 이 판단을 측정 근거로 맡겼다. 2026-10-12의 '검색 실패를 조용히 가리지 않는다' 결정은 degraded로 지킨다: text가 빠졌음을 `FindResult.degraded: ["text"]`와 find_memory 도구 설명("text: exact-word matching ran out of time")으로 모델에 전달한다. 현재 프로젝트 read의 다른 실패(read-failed 등)는 여전히 검색 실패다.
- 자동 recall은 결과의 matches만 쓰므로 코드 변경은 없었다. degraded는 find_memory 결과로 모델에 전달된다.

## read 예산의 시작 시점과 크기는 그대로 둔다 (2026-10-30)

- 측정: 네이티브가 재는 대기 시간(`queueMs`, 호스트가 요청을 등록한 뒤 worker가 claim하기까지)은 사본 벤치의 전체 행에서 0이었다(s5 258행, s7s9 516행 — 벤치는 등록 직후 같은 흐름에서 호출하므로 대기가 없다). 앱 실행의 span 값은 이번 세션에서 따로 모으지 않았다.
- 기록된 실패(2026-10-22, 10-25, 10-30)는 전부 text 단계의 예산 초과였고 대기가 원인으로 나온 적은 없다. 대기와 기한은 이미 호스트가 다룬다: reply 기한은 `remainingMs`+2초라 대기가 길어져도 typed `budget-exceeded`가 `request-timeout`보다 먼저 온다.
- 결정: 바꾸지 않는다. 예산은 지금처럼 SearchControl 등록 시점부터 `remainingMs`로 시작하고 크기는 2000ms다. `queueMs`는 2026-10-30에 넣은 계측으로 span에 계속 남으니, 앱에서 대기가 실패 원인으로 관찰되면 그때 다시 본다.

## 이번 기억 검색 개선은 스키마 마이그레이션이 없다 (2026-10-30)

- 2026-10-30의 기억 검색 수정(공백 검사 제거, 두 글자 검색어 walk, 검색어 수 상한, 읽기 캐시, text 단계 degrade)은 테이블이나 색인을 만들거나 바꾸지 않았다. 두 글자 walk가 쓰는 `nodes_project` 색인은 초기 마이그레이션에 이미 있었다. 2글자 전용 색인 후보는 S5에서 버렸다(3.6GB 재구축 비용 대비 walk가 충분해서 버렸다).
- 따라서 최신 GitHub 릴리즈 사용자 DB의 자동 마이그레이션은 해당 없음이다. 사용자 DB는 그대로 새 빌드에서 검색된다.

## 기억 검색 지연: 원문 검사 제거, 두 글자 검색어 walk, 검색어 수 상한, 읽기 캐시 (2026-10-30)

2026-10-22 결정('기억 검색은 현재 프로젝트와 다른 프로젝트를 따로 읽는다')의 '남은 일'을 닫는다. 근거 수치는 docs/memory-search-measurements.md에 있다.

- 공백 검사 제거: text·morph·두 글자 쿼리가 일치 행마다 원문 전체를 읽던 `length(trim(text))` 검사를 빼고 `memory_graph_suppressed_nodes` 숨김 검사만 남겼다. 공백만 있는 원문은 검색어 trigram을 가질 수 없어 결과가 같다(162 read에서 textIds 순서까지 동일).
- 두 글자 검색어 walk: 검색어마다 따로 전체를 훑던 `instr` 쿼리를 최신순 한 번의 walk로 바꾸고, 검색어마다 최신 textK개를 모은 뒤 모두 차면 멈춘다. 한 프로젝트 read는 `nodes_project` 색인으로 그 프로젝트만 훑는다. 결과는 검색어별 쿼리와 같다(Rust 테스트로 확인).
- 검색어 수 상한: trigram 24, 두 글자 8, morph 24. 이름 같은 것·긴 것을 남긴다. 실제 find_memory 질의는 종류별 8개 이하라 영향이 없고, 6000자 recall 질의가 예산 안에 들어온다.
- 읽기 캐시: MemoryReadSession 연결에 `PRAGMA cache_size=-262144`(256MiB)와 `mmap_size=1073741824`(1GiB 상한). RSS 증가는 측정 실행 동안 161MB.
- 효과: 258 read 실패 91→0, text cold p95 find 1831→306ms, interpret 1994→176ms, recall 1993→498ms. 현재 프로젝트 read는 2초 예산 안에 들어온다(목표치: read 실패 0, text cold p95 500ms 이하).
- 2글자 전용 색인 후보는 3.6GB 재구축 비용 대비 walk로 충분해 버렸다. Kiwi가 준비됐을 때 한글 두 글자 검색어를 morph 채널에 맡기는 후보는 이번에 따로 채점하지 않았다(한글 두 글자 낱말은 Kiwi가 형태소로 뽑는 낱말과 겹쳐 morph 채널이 이미 다룬다).

## 결함 로그는 실패 태그를 남긴다 (2026-10-31)

- 증상: 한 세션의 run 시작이 매번 `route_defect { error: 'Defect' }`로만 남았다. `orDefect`는 refusal로 바꾸지 못한 typed 실패를 `Cause.fail`로 넘기는데, `logDefect`가 `error`를 `Defect`로 고정해 실패 태그가 로그에서 사라졌다. 원인은 span(`AgentChat.start` 아래 `sql.execute` 실패)과 `DefectReporter.recent`(`SqlError`)로 따로 찾아야 했다. Mac이 비정상 종료한 뒤 그 세션의 `chat_threads` 행 overflow chain이 끊겨 있었다.
- 결정: `logDefect`는 `failureTags(cause)`로 남긴다. typed 실패는 `SqlError:UnknownError`처럼 태그와 reason으로, die는 지금처럼 `Defect`로 남는다. 2026-10-18의 기준(로그에는 오류 태그와 reason 태그만)을 따르고, 원문 메시지·SQL은 계속 남기지 않는다.
- 한계: Effect의 `classifySqliteError`는 SQLite 손상(result code 11)을 `UnknownError`로 분류해, 로그만으로는 손상과 다른 SQLite 오류를 가르지 못한다.

## 백그라운드 작업이 도는 동안 Plan은 자동으로 이어지지 않고 완료 알림을 기다린다 (2026-10-31)

- 증상: Plan을 실행하던 로컬 LLM이 백그라운드 채점 작업을 기다리며 약 4초마다 `get_background_result`와 `run_code`(덤프 행 수 세기)를 불렀다. 답을 끝내면 `canContinue`가 Plan이 ready라는 것만 보고 곧바로 다음 run을 열었다. 그래서 모델이 기다리는 방법은 폴링뿐이었다. `get_background_result`는 반복 감지에서 빠져 있어 폴링이 멈추지 않았고, 그동안 사용자 메시지는 그 run의 도구 경계에서만 끼어들 수 있었다.
- 사용자 결정: 기다림은 서버 상태로 둔다. 세션에 실행 중인 백그라운드 작업이 있으면(`BackgroundTasks.hasSession`) Plan을 자동으로 이어가지 않는다. 작업이 끝나면 완료 알림이 세션을 깨우고, 그때 Plan 이어가기를 다시 판단한다.
  - 작업의 종료 기록은 완료 알림을 내기 전에 실행 목록에서 그 작업을 뺀다. 깨운 쪽이 끝난 작업을 아직 실행 중으로 보지 않게 하기 위해서다.
  - 모델에게는 안내만 한다. 접수 결과와 아직 실행 중인 `get_background_result`의 `nextAction`, Execute 안내에 "폴링하지 말고 답을 끝내라, 완료 알림이 다음 턴을 연다"를 적는다.
- 버린 안:
  - 폴링 간격 줄이기: run이 계속 돌아 채팅이 막히는 문제가 남는다.
  - run 안에서 기다리는 도구(`wait_for_background`): 기다리는 동안 run이 잡혀 채팅을 못 한다. 2026-10-25에 `wait_subagents`를 없앤 이유와 같다.
  - 모델이 알림을 요청하는 도구(`notify_when_background_done`): 실행 중인 작업이 있다는 것은 서버가 이미 안다. 그것을 모델의 도구 호출에 맡기면, 모델이 부르지 않을 때 다시 폴링으로 돌아간다.
- 이어서 할 일: 자동 후속 run의 시작 이유는 지금 요청에만 넣는 user 턴이다(2026-10-30). 이것을 오케스트레이터가 보내는 메시지로 바꿔 대화에 남기고 화면에 보이게 한다. 사용자·모델과 다른 세 번째 발신자다.

## 첫 요청 오버헤드: 최악 조건을 재고, MCP 도구는 크기가 클 때만 lazy (2026-10-31)

- 배경: T3 Code가 실사용 실패 사례로 만든 eval로 회귀를 확인하며 도구 스키마와 설명을 줄였다(도구 컨텍스트 -66%, tool search를 켜면 -79%). 같은 기준으로 이 앱을 쟀다.
- 측정(`eval/prompt-overhead.ts`, o200k 추정 토큰): 내장 skill만 있는 임시 프로젝트에서 부모 첫 요청은 4,607, 서브에이전트 첫 요청은 3,935다. 이 저장소를 설정 그대로 재면(AGENTS.md, 프로젝트·홈 skill, MCP 4개 중 3개 연결, Kagi) 부모 17,360, 자식 16,688이다. 출처는 skill 목록 4,501, MCP 도구 3,986(ttsc-graph 도구 하나가 2,959), MCP 규칙·guide 2,467, 내장 도구 3,172, AGENTS.md 1,785다.
- 결정: run의 MCP 도구 정의(이름·설명·input schema) 길이 합이 80,000자(약 20k 토큰, 200k 창의 10%)를 넘으면 그 run의 MCP 도구를 모두 lazy로 둔다. 서버가 많고 큰 설정만 보호하는 장치다. 이 저장소 설정은 이 기준에 한참 못 미쳐 바뀌는 것이 없다.
- 보류: MCP 도구를 늘 lazy로 두는 안과 skill 목록의 description을 자르는 안. 둘 다 도구·skill 선택의 정확도를 바꾼다.
  - 실사용 기록에서 discovery 호출은 15번이었고, discovery 없이 lazy 도구를 먼저 불러 오류가 난 경우가 6번이었다. 자주 쓰는 MCP 도구(codegraph는 2,235번 호출)를 lazy로 두면 왕복과 오류가 늘 수 있다.
  - description을 250자로 자르면 skill 50개 중 36개가 잘린다.
  - 도구 사용 행동 eval을 먼저 만들고, 그 eval로 회귀가 없음을 확인한 뒤 정한다.
  - MCP 쪽은 아래 'MCP 도구는 늘 lazy (2026-10-31)'로 정했다.

## 자동 후속 run은 오케스트레이터가 보내는 메시지로 시작한다 (2026-10-31)

- 사용자 결정: 자동 후속 run(작업 완료, Plan 이어가기, kanban follow-up)이 시작한 이유는 오케스트레이터가 보내는 메시지다. 사용자·모델과 다른 발신자로 대화에 남고 화면에 보인다. 모델이 도구를 불러 알림을 기다리게 하는 안은 도구 호출에 기대는 정신 모형이라 버렸다("백그라운드 작업이 도는 동안 Plan은 자동으로 이어지지 않고 완료 알림을 기다린다 (2026-10-31)").
- 저장: `StoredUserMessage`에 `orchestrator`(`OrchestratorNote`)를 붙인다. 다음 할 일(`results`·`plan`·`board`)과 끝난 백그라운드 작업·서브에이전트 수를 담는다. 모델에는 user role로 그대로 가므로 provider 변환과 모델 전환은 바뀌지 않는다. 새 role을 두면 user role로 가르는 30여 파일을 모두 고쳐야 했다.
  - 페이지가 보내는 메시지(`RunInput`)에는 이 필드가 없다. 페이지는 오케스트레이터 메시지를 만들 수 없다.
- 내용: 시작 이유와 직전 run 이후 쌓인 작업 알림을 `<orchestrator>` 블록 하나로 보낸다. 자동 후속 run의 알림은 system prompt에 넣지 않는다.
  - 사용자 run과 승인 재개 run은 알림을 지금처럼 system prompt로 받는다. 재개 run은 도구 호출과 그 결과 사이에 메시지를 넣을 수 없다.
- 기억: user 노드로 기록하지 않는다. 그래서 기억 승격을 허락하는 사용자 턴이 될 수 없다. compaction의 사용자 턴 순번(`userTurns`)은 user 노드와 맞춰 요약을 고르므로, 오케스트레이터 메시지는 세지 않는다.
- 화면: 사용자 메시지와 같은 자리에 색만 달리한 말풍선으로 "오케스트레이터: 백그라운드 작업 2개 끝남, Plan 이어서 진행"처럼 보인다. 따로 접는 영역은 두지 않는다(사용자 결정).
- 2026-10-30 "자동 후속 run은 시작 이유를 요청 안의 user 턴으로 보낸다"의 요청 전용 턴(`followupTurnHook`)을 대체한다. user role로 보낸다는 점과 Anthropic 안전망(`Continue.` 턴)은 그대로다.

## 프로젝트 안을 가리키는 링크의 거부는 실제 경로를 알려 준다 (2026-10-31)

- 배경: 도구 사용 eval(`eval/tool-use.ts`)의 `symlinked-package`(pnpm `node_modules` 링크 너머 README 읽기)가 GLM-5.3-Flash-NVFP4에서 3번 모두 실패했다. 거부 문장은 "Links are not followed; use the real path."뿐이라 모델이 실제 경로를 몰랐다. 그래서 바깥 도구(`inside_project` 거부), `find_memory`, code skill 저장·실행까지 돌다가 46–192초 걸렸다. 실사용 기록에도 `symlink` 거부가 10번 있다.
- 결정: 링크는 지금처럼 따라가지 않는다. `symlink` 거부에 링크가 이끄는 프로젝트 상대 경로를 `target`으로 싣고, 모델이 읽는 detail 끝에 `Real path: <경로>`를 붙인다. 링크를 따라간 경로가 프로젝트 밖, `.git`, credential이거나 대상이 없으면 싣지 않는다. 절대 경로와 프로젝트 밖 위치는 대화에 내보내지 않는다.
- 결과: 같은 케이스가 3/3 통과했고, 거부된 첫 읽기 다음 호출 한두 번으로 4–17초에 끝났다. 케이스의 기대는 `symlink` 실패 1번을 허용하고 호출 3번 이하로 바꿨다.

## 앱 API를 모두 Effect HttpApi 계약으로 옮긴다 (2026-10-31)

- 사용자 결정: React Router 리소스 라우트(`app/routes/api/*`)를 Effect `HttpApi` 계약으로 옮기고, 브라우저는 그 계약에서 만든 `HttpApiClient`로 부른다. 브라우저가 응답 타입을 다시 선언하던 `app/entry/api.ts`의 `call<T>`(검사 없는 캐스팅)를 없애는 것이 목적이다. 계획은 [httpapi-migration.md](httpapi-migration.md)다.
- "채팅 run과 join을 Effect HttpApi로 연다 (2026-10-27)"의 "다른 API는 지금 route에 남는다"를 대체한다.
- OpenAPI 스펙에서 client를 생성하지 않는다. 같은 모노레포라 계약에서 client를 바로 만들고, 생성 코드는 brand·TaggedUnion·Schema 변환을 잃는다.
- 계약은 memory-agent `memory-agent/app-api`(브라우저용, 서버 코드 import 없음)이고, handler는 앱 `app/.server/api/`다. `ChatApi`와 `AppApi`를 web handler 하나로 열고 RR에는 splat 라우트 하나만 남긴다. 응답 JSON 모양과 status, 거절 body(`{ error, reason? }`)는 바꾸지 않는다.
- 순서: HttpApi 이전(group 단위) → `_index` loader가 react-query 캐시를 미리 채움(react-query가 유일한 캐시) → ETag는 측정 뒤 이득이 있을 때만, `AppEvents` revision 기반으로.

## MCP 도구는 늘 lazy (2026-10-31)

- 사용자 결정: run의 MCP 도구는 크기와 상관없이 모두 lazy로 둔다. 이름만 discovery 도구 설명에 오르고, 모델이 요청한 뒤에 전체 정의가 간다. 대화가 한 번 찾은 도구는 그 대화의 다음 run에도 전체로 간다. 서버 guide는 지금처럼 system prompt에 남는다. 같은 날 정한 '정의 길이 합이 80,000자를 넘을 때만 lazy' 규칙(`maxEagerMcpToolCharacters`)을 대체한다.
- 근거: 도구 사용 eval에 MCP 케이스 3개를 더했다(이슈 조회, 검색 뒤 댓글, 서버 guide가 먼저 쓰라고 한 코드 인덱스 도구). GLM-5.3-Flash-NVFP4로 3번씩 돌려 eager 9/9, lazy 9/9였다. lazy에서 discovery 전에 MCP 도구를 불러 오류가 난 경우는 없었다. guide가 권한 도구는 3번 모두 discovery 뒤에 그대로 썼다.
- 비용: 대화마다 discovery 호출이 1번 는다. 서브에이전트는 자기 대화라 다시 찾는다. 검색 뒤 댓글 케이스에서는 lazy일 때만 `find_memory`를 먼저 부르는 호출이 매번 1번 더 있었다.
- 절감: 이 저장소 설정에서 MCP 도구 정의는 부모·자식 첫 요청마다 3,986 토큰이었다('첫 요청 오버헤드' 항목). 이 몫이 discovery 도구 하나로 바뀐다.

## 칸반 요약과 보드에서 내부 표시와 겹치는 표시를 걷어낸다 (2026-10-31)

- 사용자 결정: 채팅의 Plan 패널은 계획 내용 접이식 대신 칸반 요약을 바로 보여 준다(`boardSlot`). 칸반이 계획 설명과 다를 바 없어 보였기 때문이다. 사용자 요청으로 직관적이지 않은 요소를 같이 정리했다.
- 화면에서 `Plan v{version}`을 뺀다(채팅 요약·보드 시트·프로젝트 보드 줄). 버전은 내부 식별자이고, 오래된 계획은 "Goal이 변경되어…" 문구가 따로 알린다. 계획 닫기는 여전히 버전으로 요청한다. "프로젝트 보드를 한 보드로 합치고 카드를 다른 대화로 옮기기 (2026-10-22)"의 대화별 패널에서 버전 표시를 대체한다.
- 보드 루프 상태는 정상일 때 숨기고 "칸반 실행 중"만 둔다. 재시도 중·소진·결함일 때만 "보드 루프: …"와 다시 시작 버튼이 보인다.
- "칸반으로 실행"을 "칸반으로 전환"으로 바꾸고, 무엇이 바뀌는지 툴팁으로 알린다. 버튼은 Plan이 이미 실행 중일 때만 보이므로 "계획 실행"과 같은 이름이면 두 실행이 헷갈린다. 서버도 실행 중인 Plan만 받으므로(`plan_not_executing`) 프로젝트 보드 줄에서도 실행 중인 Plan에만 보인다.
- 칸반 루프가 도는 동안 Plan 패널의 "계획 실행"·"구현 계속"을 숨긴다. 칸반 세션의 채팅 모델은 카드를 직접 실행하지 않는데, 이 버튼은 모델에게 첫 미완료 단계부터 실행하라고 보낸다.
- 채팅 요약의 상태별 개수는 0인 열과 완료를 뺀다. 완료는 진행 막대 줄이 센다. "보드 열기"는 패널의 실행 버튼과 겨루지 않게 outline이다.
- 보드 시트의 접이식 패널 제목은 실제로 담은 것(Goal 스케줄·대기 중인 변경·변경 이력)만 나열한다.
- 카드의 의존 표시는 아직 끝나지 않은 선행 카드 수를 "선행 N"으로 보인다. 끝난 선행 카드는 세지 않는다. 전체 의존 목록은 카드 peek에 있다.

## 칸반 보드 화면을 덜어낸다 (2026-10-31)

- 사용자 요청으로 보드 시트와 프로젝트 보드에서 직관적이지 않은 요소를 정리했다. "칸반 보드 화면 (2026-10-18)"의 카드 구성과 헤더를 아래처럼 바꾼다.
- 카드의 작성자 아바타는 사용자가 마지막으로 바꾼 카드에만 둔다. 오케스트레이터가 카드를 옮기는 것은 보드의 평소 흐름이라, 모든 카드에 같은 로봇 아이콘이 붙어 줄 하나를 차지했다. 마지막 변경자는 카드 peek에 그대로 있다. 보일 것이 없는 카드에는 아래 줄이 없다.
- 선행 카드 표시("선행 N")는 시작하지 않은 카드(backlog·ready)에만 둔다. 진행 중이거나 끝난 카드는 이미 선행 조건을 지났다.
- 카드의 대화 이름은 두 대화 이상의 카드가 보일 때만 붙인다.
- 빈 열은 놓을 자리로 남기되 좁게(8rem) 두고, 카드가 있는 열이 나머지 폭을 나눈다. 열 접기 버튼은 열에 마우스를 올리거나 포커스할 때만 보인다(터치 기기에서는 늘 보인다).
- 키보드 안내 문장을 설명 줄에서 빼고 키보드 아이콘 버튼의 툴팁으로 옮긴다. 프로젝트 보드는 실행 중인 계획이 있을 때만 이 버튼을 둔다. 불러오는 동안에는 이 버튼이 유일한 포커스 대상이라 시트가 먼저 포커스해 툴팁이 열렸다.
- 보드 시트와 프로젝트 보드의 접이식 패널은 전체 폭 테두리 상자 대신 동작 줄 오른쪽 버튼으로 연다. 프로젝트 보드의 버튼 이름은 "대화 순서와 상태"이고, 순서 안내 문장은 패널 안으로 옮긴다. "보드 밖 Plan"은 "실행 중이 아닌 계획"으로 부른다.

## 기억 검색 융합 가중치: 벡터 채널을 2로 올린다 (2026-10-31)

- 근거: 실제 사용 기록으로 만든 관련성 세트(S3, find 202 · recall 174)와 eval:recall로 후보를 하나씩 채점했다(docs/memory-search-measurements.md S8).
- 채점: 벡터 컷 0.1(기각 — find R@5·R@12 하락), 다른 프로젝트 순위 이어 붙이기(단독 통과), 벡터 가중치 1→2(통과), 두 채택 후보의 결합(기각 — find MRR 0.230이 기준선 0.235 밑으로 내려감), 4-bit 양자화 손실(수치만 기록: overlap@5 1.000, top1 동일 82.5%, 평균 점수 차 2.2e-3 — 양자화는 2026-10-18 결정대로 유지).
- 결정: `searchTuning.vectorWeight`를 1→2로 바꾼다. find MRR 0.235→0.245, Recall@5 0.273→0.284, Recall@12 0.391→0.399, recall MRR 0.083→0.087 — 두 세트 어디에서도 기준선보다 낮지 않다. `exactFirst`(식별자 질의) 경로는 고정 가중치 2/1/1을 쓰므로 영향이 없다.
- otherProjectMerge는 "alternate"를 유지한다. append는 단독으로는 통과했지만(find R@12 0.441) 결합에서 find 202쌍 중 1위였던 답을 잃은 5쌍(2쌍은 상위 16에서 완전히 빠짐)이 벡터 밀어올림과 겹쳐 MRR 이득을 지웠다. 채점 기준("두 세트 어디에서도 기준선보다 낮지 않다")을 기본값 구성이 통과해야 한다는 뜻으로 읽었다.
- 잔여: eval:recall은 세션을 단일 프로젝트로 만들어 otherProjectMerge 경로를 지나지 않으므로 append·merge 변경의 무회귀 확인만 가능하다. 다른 프로젝트 순위 합치기는 기본값 변경 없이 후보 수치만 남았다.

## 사이드바에서 자리를 차지하던 표시를 정리한다 (2026-10-31)

- 사용자 요청으로 왼쪽 사이드바를 정리했다.
- "판단 대기"와 "칸반 보드"를 한 줄에 나란히 둔다. 판단 대기 배지는 기다리는 판단이 있을 때만 보인다.
- 작업 위치 필터는 목록 위의 전체 폭 선택 상자 대신 "대화" 머리줄의 아이콘 메뉴로 연다. 필터를 쓰는 동안에는 버튼에 그 위치 이름이 보인다.
- 대화 행의 위치 칩은 모든 위치를 볼 때 worktree에서 돈 대화에만 붙인다. 저장소 본체에서 돈 대화는 거의 모두 같은 브랜치(main)라 칩이 제목만 가렸다. 브랜치별로 보려면 필터를 쓴다.
- 대화 행의 보관·삭제 버튼은 마우스를 올리거나 포커스할 때 행 끝 위에 겹쳐 나타난다. 전에는 보이지 않는 동안에도 모든 행에서 그 폭을 차지해 제목이 일찍 잘렸다.
- 하단 계정 전환기에서 호환 계정의 "모델 N개"를 뺀다. 모델이 없을 때의 "모델 없음"만 남긴다.

## 왼쪽 패널을 shadcn Sidebar로 옮긴다 (2026-10-31)

- 사용자 요청으로 이미 있던 것 밖의 shadcn 컴포넌트를 들여와 왼쪽 패널에 썼다. shadcn 컴포넌트는 skill이나 CLI(`shadcn add`)로만 추가한다(사용자 지시). 이번에는 `shadcn add sidebar alert-dialog`로 `sidebar`, `alert-dialog`, `skeleton`, `hooks/use-mobile`을 받았다.
- CLI는 이미 있는 `button`·`input`·`separator`·`tooltip`·`sheet`도 덮어쓴다. `button`의 `ghost-muted`처럼 저장소가 고친 내용이 지워지므로 되돌렸다.
- CLI가 준 `sidebar.tsx`는 anti-slop lint(`typeof`, 근거 없는 `as`)와 Effect 진단(불필요한 화살표 블록)에 걸린다. 동작은 두고 그 부분만 고쳤다. `SidebarSeparator`는 base-mira 원본에서 `w-auto`가 `Separator`의 `data-horizontal:w-full`에 져서 사이드바 밖으로 8px 넘쳤다. 그래서 `data-horizontal:w-auto`로 고쳤다.
- 패널은 `SidebarProvider`·`Sidebar`·`SidebarInset` 구조다. ⌘B/Ctrl+B나 가장자리 레일로 접는다. 접혔을 때와 768px 미만 화면에서는 본문 왼쪽 위의 버튼으로 다시 연다. 좁은 화면에서는 전에 18rem 패널이 늘 폭을 차지했는데, 이제 시트로 열린다.
- 접힘 상태는 새로고침하면 펼친 상태로 돌아간다. 저장해 두면 SSR이 펼친 화면을 그린 뒤 접히는 깜빡임이 생긴다.
- "판단 대기"와 "칸반 보드"는 `SidebarMenu`의 두 줄로 둔다. 같은 날 앞 결정에서는 한 줄에 나란히 두었는데, 사이드바 메뉴의 표준 모양을 따른다.
- 대화 행의 보관·삭제는 행 끝에 겹쳐 뜨던 버튼 두 개 대신 `SidebarMenuAction`(…) 메뉴 하나에 둔다. 보관은 한 번 더 눌러야 한다.
- 대화 원본 삭제는 `window.confirm` 대신 `AlertDialog`로 확인받고, 확인 창에 대화 제목을 보인다. 보관함의 삭제도 같은 확인을 쓴다.
- 대화 목록을 불러오는 동안에는 "아직 대화가 없어요" 대신 Skeleton을 보인다. `SidebarMenuSkeleton`은 폭을 무작위로 정해 SSR 결과와 hydration이 어긋나므로 고정 폭 `Skeleton`을 쓴다.

## 손으로 만든 토글·진행 막대·확인 창을 shadcn 컴포넌트로 바꾼다 (2026-10-31)

- 사용자 요청으로 나머지 화면에서 손으로 만든 요소를 shadcn 컴포넌트로 바꿨다. `shadcn add progress toggle-group button-group`으로 `progress`, `toggle`, `toggle-group`, `button-group`을 받았다.
- 이번에는 전체 설치(`shadcn add --all`)를 하지 않고, 쓰는 곳이 있는 것만 받았다. 전체 설치를 하면 이미 고친 `button`·`sheet` 등 30여 개 파일을 다시 되돌려야 한다. `chart`·`calendar`·`carousel`·`drawer`·`form`·`sonner` 같은 컴포넌트는 recharts·react-day-picker·embla·vaul·react-hook-form·next-themes 의존성을 끌고 온다. 쓰지 않는 파일마다 anti-slop lint와 Effect 진단도 고쳐야 한다.
- 입력창의 "대화·Goal·Plan" 선택은 버튼 세 개와 `aria-pressed` 대신 `ToggleGroup`(하나만 눌림)이다. 화살표 키로 옮겨 다닐 수 있다. 눌린 단계를 다시 누르면 아무것도 바꾸지 않는다.
- 프로젝트 칸반 보드의 "보이는 대화" 칩은 `ToggleGroup multiple`이다. "모든 대화"는 그 앞의 `Toggle`이며, 다시 눌러도 눌린 채로 남는다.
- Plan 요약의 완료 막대는 손으로 만든 `role="progressbar"` 대신 `Progress`다. 카드가 없으면 `max`를 1로 두어 0으로 나누지 않는다.
- 사이드바 "대화" 머리줄의 "새 대화"와 대화 상대 메뉴는 `ButtonGroup`으로 묶은 outline 분할 버튼이다.
- 구독 계정 로그아웃과 호환 엔드포인트 삭제의 `window.confirm`은 `AlertDialog`로 바꿨다. 확인 버튼을 누르면 창을 닫고 동작을 보낸다. 채팅 쪽에 남은 `window.confirm` 두 곳(`message.tsx`, `chat-panel.tsx`)은 다른 작업이 그 파일을 고치는 중이라 이번에 건드리지 않았다.

## ACP 브리지의 로그인 확인은 앱의 현재 provider로 한다 (2026-10-31)

- 문제: ACP 브리지는 `session/new` 전에 `GET /api/auth`를 provider 없이 불렀다. provider가 여럿이 된 뒤 이 경로는 provider를 꼭 받았으므로(400 `invalid_provider`), 실제 앱에서는 에디터로 새 대화를 열 수 없었다. 브리지 테스트는 `/api/auth`를 signed-in 고정 응답으로 바꿔 이것을 가렸다.
- 결정: `/api/auth`의 `provider`는 선택이다. 없으면 앱의 현재 provider(`ActiveProvider.provider`: 전역 설정의 provider, 없으면 `openai`)로 답한다. 실행이 쓰는 provider이므로 브리지는 그대로 provider 없이 묻는다. 페이지는 지금처럼 provider를 넘긴다.
- 브리지의 `login_required` 안내는 "앱에서 지금 쓰는 모델 제공자에 로그인하세요."다. ChatGPT만 있던 때의 문구를 바꿨다.
- 테스트: 브리지 테스트는 고정 응답 대신 테스트 앱의 `/api/auth`(같은 규칙)를 묻는다. 현재 provider가 로그인하지 않았으면 `session/new`가 거절되고 세션이 생기지 않는다.
- 실제 앱 확인(2026-10-31): 실행 중인 앱은 provider 없는 `/api/auth`에 400 `invalid_provider`로 답했다. `openai`·`anthropic`·`openai-compatible`은 provider를 주면 모두 signed-in이었다. 새 코드는 dev backend를 다시 띄워야 반영된다.

## shadcn CLI가 쓴 코드는 anti-slop lint에서 뺀다 (2026-10-31)

- 사용자 결정. `apps/agent/app/components/ui/**`와 `apps/agent/app/hooks/**`에는 anti-slop·anti-slop-effect 규칙을 끈다. 루트 `vite.config.ts`는 규칙 목록을 `antiSlopRules` 하나로 두고, 전역 설정과 이 override가 같이 쓴다.
- CLI가 쓴 원본에는 `typeof` 분기와 `as React.CSSProperties` 같은 단언이 흔하다. 이것을 저장소 규칙에 맞추려고 매번 고치면 `shadcn add --diff`가 upstream 변경 대신 우리 수정을 보여 주고, 컴포넌트를 받을 때마다 손이 간다.
- shadcn lint 규칙(`no-raw-colors`, `no-unknown-classes` 등)과 Effect 언어 서비스 진단은 이 폴더에도 그대로 적용된다.
- 이미 고친 `sidebar.tsx`·`toggle-group.tsx`의 수정은 되돌리지 않는다. 앱 코드가 그 `CSSProperties` 선언에 기대고, `SidebarSeparator` 수정은 사이드바가 8px 넘치던 버그를 고친 것이다.

## 채팅 메시지를 shadcn Message·Bubble로 그린다 (2026-10-31)

- 사용자 요청으로 채팅 화면에서 손으로 만든 요소를 shadcn 레지스트리의 채팅 컴포넌트로 바꾼다. 첫 단계로 `shadcn add message bubble`을 받았다.
- 사용자 메시지는 `Message align="end"` 안의 기본(primary) `Bubble`이다. `#N` 이미지 칩과 첨부 이미지는 그대로다.
- 오케스트레이터 메시지는 `MessageHeader`("오케스트레이터") 아래 `secondary` Bubble이다. 예전 말풍선 앞의 "오케스트레이터:"는 머리줄로 옮겼다.
- 답변은 `Message`와 `MessageContent`로 감싼다. 예전의 85% 폭 제한이 없어져 답변이 대화 폭을 다 쓴다.
- BTW 패널의 질문은 `muted` Bubble, 답변은 같은 `Message` 틀이다.
- 글자 크기: Message와 Bubble은 base-mira 기본인 `text-xs`다. 그런데 Streamdown은 `text-sm` 본문에 맞춰 인라인 코드와 제목 크기를 정한다. 본문만 xs로 줄이면 인라인 코드가 본문보다 커진다. 그래서 답변 Markdown과 사용자·BTW 질문 본문은 전처럼 `text-sm/relaxed`다. 오케스트레이터 알림은 Bubble 기본 크기를 쓴다.

## 채팅의 남은 window.confirm을 AlertDialog로 바꾼다 (2026-10-31)

- 채팅 화면의 마지막 두 `window.confirm`을 `AlertDialog`로 바꿨다. 이제 앱에 `window.confirm`은 없다.
- 서브에이전트 작업 카드의 "삭제"는 "이 작업의 기록을 삭제할까요?" 창을 연다. transcript와 locator만 지우고 채택된 project memory와 provenance는 남는다는 설명은 그대로다. 창의 "삭제"를 눌러야 `onDeleteTask`가 불린다.
- 이미지 생성 의도로 보낸 프롬프트는 바로 생성하지 않고 "이미지를 만들까요?" 창을 연다. 유료 미디어 모델을 부를 수 있다는 설명은 그대로이고, "만들기"를 누르면 생성하고 성공하면 입력창을 비운다. 취소하면 입력창은 그대로 남는다.
- 입력창 비우기(초안·첨부·이미지 의도·안내 문구)는 `clearComposer` 하나로 모아 보내기, 대기열 넣기, 이미지 생성, 지우기 단추가 같이 쓴다.

## 도구 호출과 추론을 shadcn Trace 행으로 보여 준다 (2026-10-31)

- `shadcn add trace`로 받은 `Trace` 컴포넌트로 답변 속 도구 호출과 추론을 그린다. 테두리 있는 카드 대신 아이콘과 제목 한 줄이다. 누르면 펼쳐져 왼쪽 선 안에 내용이 보인다.
- 도구 호출 행: 렌치 아이콘, 도구 표시 이름. 상태 글자는 끝나지 않은 호출에만 붙인다. 실행 중(제목 shimmer), 승인 대기, 실패·거부됨·자동 검토로 막힘(빨간 줄)이다. 정상 완료는 글자 없이 둔다. 원래 도구 이름(`read_file` 등)은 펼친 내용의 "인자" 머리에 있다.
- 추론 행: 뇌 아이콘, "추론 중"(스트리밍 중, shimmer) 또는 "추론 내용". 전처럼 처음에는 접혀 있다.
- 서브에이전트 작업 카드와 SVG 그림은 행으로 바꾸지 않았다. 작업 카드는 다시 시도·보관·삭제 단추가 있는 조작 화면이고, 그림은 호출의 결과 자체라서 접지 않는다.
- 연속한 행을 `Trace`로 묶지 않고 각 행을 `MessageContent`에 바로 둔다. 레지스트리 예제는 묶지만, 묶으면 작업 카드와 그림이 끼어 있을 때 묶음을 나누는 코드가 필요하다. 차이는 행 간격 2px이다.
- BTW 답변의 검색 도구 줄도 `TraceLine`이다.

## 도구 인자와 결과를 shadcn CodeBlock으로 보여 준다 (2026-10-31)

- `shadcn add code-block`으로 `CodeBlock`, `useHighlightedCode` 훅, Shiki 하이라이터(`~/lib/highlighter.tsx`)를 받았다. `shiki`는 이미 Streamdown이 쓰던 4.5.0이고, pnpm `catalogMode: prefer`로 catalog에 들어갔다.
- 도구 호출 행을 펼치면 "인자 · `도구 이름`"과 "결과"가 작은(sm) CodeBlock으로 보인다. JSON이면 들여 써서 JSON으로 칠하고, 아니면 받은 글자 그대로다. 긴 줄은 접고, 높이는 16rem에서 잘라 스크롤한다. 각 블록에 복사 단추가 있다. 실패한 결과는 destructive 블록이다.
- 하이라이터는 행을 펼칠 때 처음 불린다. 접힌 행은 Shiki를 불러오지 않는다.
- CLI 원본을 그대로 두는 범위를 넓혔다. `~/lib/highlighter.tsx`도 anti-slop override에 넣었다. shadcn의 `no-inline-styles`는 ui 폴더와 하이라이터에서 끈다. CodeBlock은 줄 번호 카운터를, 하이라이터는 Shiki 토큰 색을 inline style로 준다.
- Effect 언어 서비스에는 파일 glob으로 진단을 끄는 설정이 없다. 그래서 `highlighter.tsx` 맨 위에 `// @effect-diagnostics asyncFunction:off` 한 줄만 더했다. 하이라이터는 Shiki를 Promise로 불러온다.
- Markdown 안의 코드 블록은 그대로 Streamdown의 code 플러그인이 그린다. 스트리밍 중인 답변의 코드 블록과 복사·다운로드 동작을 Streamdown이 이미 맡고 있다.

## 도구 블록도 Streamdown의 하이라이터로 칠하고, CLI가 쓴 코드도 lint를 받는다 (2026-10-31)

- 사용자 결정. 위의 "shadcn CLI가 쓴 코드는 anti-slop lint에서 뺀다"를 되돌린다. 폴더 전체에서 규칙을 끄지 않는다. 루트 `vite.config.ts`의 lint 설정은 그 결정 전으로 돌아갔다. ui 폴더 override는 원래 있던 shadcn `no-restyle`·`no-arbitrary-values`·`require-static-classes` 셋만 끈다.
- CLI로 받은 파일이 규칙에 걸리면 그 파일을 고친다. `code-block.tsx`는 `typeof` 대신 `Predicate.isString`을 쓰고, 줄 번호 시작값을 `CSSProperties`에 선언한 `--code-block-line-start`로 넘긴다. inline `counterReset`이 없어져 `no-inline-styles`를 끄지 않아도 된다.
- 위의 "도구 인자와 결과를 shadcn CodeBlock으로 보여 준다"에서 하이라이터 부분을 되돌린다. CLI가 함께 준 `~/hooks/use-highlighted-code`·`~/lib/highlighter.tsx`와 직접 의존성 `shiki`를 지웠다. Streamdown이 이미 Shiki 하이라이터(`@streamdown/code`)를 들고 있다.
- 답변 Markdown과 도구 블록이 하이라이터 하나를 같이 쓴다. `markdown.tsx`가 `createCodePlugin`으로 만든 `codeHighlighter`를 내보내고, 도구 블록은 그 `highlight()`로 토큰을 받는다. 언어 문법은 한 번만 불러온다.
- 토큰 색은 `--token-light`·`--token-dark` 사용자 정의 속성으로 넘기고, `app.css`의 `code-token` 유틸리티가 테마에 맞는 쪽을 고른다. 문법을 불러오기 전과 JSON이 아닌 텍스트는 칠하지 않은 글자로 보인다.
- ui 폴더에서 남은 세 shadcn 규칙까지 켜면 위반이 120개쯤이다(`no-restyle` 77, `no-arbitrary-values` 42, `require-static-classes` 1). 대부분 CLI 원본이고, shadcn lint 문서도 컴포넌트 폴더에서는 `no-restyle`를 끄라고 권한다. 켤지는 따로 정한다.

## 대화 기록 스크롤을 shadcn MessageScroller로 옮긴다 (2026-10-31)

- 채팅 컴포넌트 교체의 다음 단계로 `shadcn add message-scroller`를 받았다. 의존성 `@shadcn/react`가 catalog에 들어갔다.
- `ChatHistory`가 손으로 하던 스크롤 관리를 지운다. 맨 아래 고정, 내용이 커질 때 따라 내려가기, 이전 페이지를 위에 끼울 때 읽던 자리 지키기를 이제 MessageScroller가 맡는다.
- 맨 아래에서 120px 안이면 새 내용을 따라간다(`scrollEdgeThreshold`). 예전 `pinnedToBottom`과 같은 거리다. 그보다 멀면 아래로 가는 단추가 나타난다.
- 이전 페이지는 예전처럼 위쪽 200px 안에 들어오면 불러온다. 감지용 1px 요소는 MessageScroller의 항목이 되지 않도록 `MessageScrollerContent` 밖, viewport 맨 위에 둔다. 불러오기에 실패하면 다시 시도 단추를 목록 위에 띄운다. 목록 안의 첫 자식이 되면 위에 끼운 페이지로 잘못 읽히기 때문이다.
- `MessageScrollerContent`는 대화 열의 폭·여백·간격을 앱 코드가 정한다. 루트 `vite.config.ts`의 `no-restyle`에 이 컴포넌트만 `spacing`을 허용하는 contract를 더했다. 규칙을 끄지 않는다.

## 버튼 크기 계층을 폰트 기준으로 통일한다 (2026-11-02)

- 사용자 결정. 사이드바와 채팅 UI를 비슷한 원칙으로 개편하되, 같은 계층의 컨트롤 크기가 어긋난 곳은 "주변 폰트와 어울리는지"로 판정한다. 버튼의 글자 크기가 그 자리의 본문 글자보다 작으면 어긋난 것이다.
- 크기 사다리는 유지한다: `xs`(h-5, 글자 `text-3xs`) → `sm`(h-6, 글자 `text-xs`) → `default`(h-7) → `lg`(h-8). 값을 바꾸지 않고 사용 위치만 고친다.
- 규칙: 라벨이 보이는 주요 액션은 `sm` 이상(버튼 글자가 본문 `text-xs`와 같아진다). `xs`는 본문 `text-2xs` 상태줄의 트리거, hover 때만 보이는 아이콘 행 컨트롤(`icon-xs`), 문장 안 link 버튼으로 한정한다. 아이콘 전용 행 컨트롤은 `icon-xs`를 쓰되 라벨 액션과 나란히 둬 `icon-sm`과 섞이지 않게 한다.
- 적용: 대기 메시지 "보내기", 서브에이전트 작업 카드(다시 시도·보관·삭제·Work Trace에서 보기), 결정 프롬프트 선택지, 판단함 "카드 보기", 칸반 열 접기(칸반 위/아래 이동과 같은 계층이라 `icon-sm`으로), 프로젝트 보드 행(칸반 전환·카드 추가·대화 열기)을 `xs`/`icon-xs`에서 `sm`/`icon-sm`으로 올린다.
- 사이드바: 보관함 트리거를 `Button sm`(24px)에서 `SidebarMenuButton`(h-8)으로 바꿔 대화 행과 같은 계층·hover로 맞춘다. 보관함 행의 복원·삭제도 `xs`에서 `sm`으로 올리고 행 높이를 h-8로 맞춘다. 사이드바 가로 인셋은 16px(`px-4`)로 통일한다: 접힘 트리거(`px-3`→`px-4`), 섹션 본문(`px-3`→`px-4`), 세션 헤더(이미 `px-4`). `SidebarGroup`의 `px-2`는 shadcn CLI 원본이므로 그대로 둔다.
- 폰트 기준으로 남는 `xs`: 백그라운드 작업 상태줄 트리거(주변 `text-2xs`라 `text-2xs`를 명시), queue·보드 행의 hover 아이콘 컨트롤, 프로젝트 보드 시트의 link 버튼.
- 컴포저 상태줄의 컨텍스트 게이지도 상태줄 트리거 계층이므로 `Button xs`로 옮긴다. 가득 찼을 때의 경고색은 Button에 `warning` variant(경고색 글자, hover 배경)로 더한다. 글자 크기·색을 호출부에서 고쳐 쓰면 `no-restyle`에 걸리므로 변형으로 해결한다.
- 승인 카드와 결정 프롬프트는 같은 "사람의 판단" 카드인데 `sm`과 `xs`로 갈라져 있었다. 폰트 기준으로 둘 다 `sm`으로 통일한다.
- 아이콘도 같은 계층끼리 같은 크기로 맞춘다. 컴포저 상태줄(`text-2xs`)의 아이콘은 14px(`size-3.5`), 그 밖의 본문·버튼 옆 아이콘은 16px(`size-4`)가 기본이고, 명시가 없으면 컴포넌트가 가진 사다리(Button size별, SheetTitle 등)를 따른다. 계정 스위처 행의 위·아래 화살표와 스피너를 14px에서 16px로 맞추고, SheetTitle 안의 아이콘은 명시를 지워 컴포넌트 기본값을 따르게 한다.
- 사이드바 헤더의 나란한 컨트롤은 같은 크기여야 한다. 리포트 링크(32px raw)와 테마 선택(h-8)을 설정·사이드바 토글과 같은 24px로 내리고, BTW 플로팅 버튼도 나란한 Work Trace 플로팅 버튼과 같은 `sm`으로 맞춘다. Work Trace의 Live·Review 토글은 `xs`에서 `sm`으로 올린다.
- 여백도 계층에 맞춘다: 스위처 오류 줄의 인셋을 `px-1`에서 행 인셋 `px-2`로 맞춘다.

## ui 폴더도 shadcn 규칙을 no-restyle 하나만 빼고 받는다 (2026-10-31)

- 사용자 결정. UI 일관성과 간격을 지키려고 `apps/agent/app/components/ui/**`에서 `no-arbitrary-values`·`require-static-classes`를 켠다. `no-restyle`만 끈다. 컴포넌트끼리 클래스로 조합하는 폴더라서, @shadcn/lint 문서도 이 규칙만 끄라고 권한다.
- CLI 원본의 임의 값 47곳을 테마 값으로 바꿨다. 간격(`p-[3px]` → `p-0.75`, `py-[calc(--spacing(1.25))]` → `py-1.25`)과 글자 크기(`text-[0.625rem]` → `text-3xs`)는 같은 값이다.
- 반경은 가장 가까운 단계로 맞췄다. `rounded-[calc(var(--radius-sm)-2px)]`는 `rounded-xs`(0.32px 작아짐), 사이드바 메뉴 단추의 `rounded-[calc(var(--radius-sm)+2px)]`는 `rounded-md`(0.56px 작아짐)다.
- `transition-[…]`는 Tailwind 표준 묶음(`transition-all`, `transition`)으로 바꿨다. 사이드바 메뉴 단추처럼 예전에 크기만 움직이던 곳은 이제 hover 색도 150ms 동안 바뀐다. 다른 단추가 이미 그렇게 움직인다.
- 색·그림자·easing은 `app.css`에 이름 있는 토큰으로 옮겼다: `secondary-hover`, `muted-hover`, `primary-tint`, `primary-tint-hover`, `shadow-sidebar-outline`, `shadow-sidebar-outline-hover`, `ease-in-expo`, `ease-out-quint`. `rounded-inherit` utility도 더했다. `tinted` Bubble의 다크 색은 `.dark`의 `--primary-tint`가 맡는다.
- `InputGroupButton`은 cva 결과를 `Button`의 className으로 넘겨 `require-static-classes`에 걸렸다. `data-size` 선택자를 쓰는 정적 클래스 목록으로 바꿨다.
- 바꾼 표는 ui 폴더 README에 있다. 앞으로 CLI로 받는 파일도 같은 표로 바꾼다.

## 사이드바 대화 목록: 진행 중인 대화를 맨 위에, 보관함은 아래 칸으로 (2026-11-02)

- 대화 목록을 접을 수 있는 섹션 세 개로 나눈다: "진행 중", "대화", "보관함". 세 섹션의 머리말은 같은 모양(작은 대문자 글씨, 펼침 화살표, 오른쪽에 개수)이다. "진행 중"에는 지금 답변을 만드는 대화와 칸반 보드가 돌고 있는 대화가 모이고, 비어 있어도 섹션은 남아 "없어요"라고 알린다. "대화"에는 나머지가 원래 순서(최근 생성순)로 온다. "진행 중"·"대화"는 펼친 채, "보관함"은 접힌 채 시작한다.
- 목록 위의 "대화" 제목 줄은 없앴다. 섹션 이름과 겹쳐 계층이 헷갈렸다. 그 자리는 폭을 채운 "새 대화" 버튼이 맡고, 작업 위치 필터가 그 아래 줄이다.
- 진행 중인 행에는 제목 오른쪽에 회전 표시(`Spinner`)를 붙인다. 화면 읽기 이름은 "답변 중" 또는 "보드 실행 중"이다.
- 답변 중인지는 서버가 정한다. `GET /api/projects/:project/running`이 그 프로젝트의 보관 안 된 대화 중 run이 실행 중인 id를 돌려준다(`AgentChat.runningSessions`, 프로세스 안 live run 레지스트리). run 시작·끝은 이미 세션 `run-state` 이벤트로 나가므로, 그 이벤트가 이 목록도 다시 읽게 한다. 보드 실행 여부는 기존 `/boards`의 `kanbanActive`를 쓴다.
- 세 섹션은 같은 급이다. 보관함도 구분선이나 맨 아래 밀어내기 없이 "대화" 바로 다음에 오고, 행도 다른 대화와 같은 `SidebarMenuButton`이다. 보관된 행을 누르면 복원·원본 삭제 메뉴가 열린다. 섹션이 비어도 머리말은 남기고(보관함은 하나도 없을 때만 숨김) 안에 "없어요" 한 줄을 둔다.
- 섹션 머리말은 목록을 스크롤할 때 위에 붙어 있다(sticky). 자기 섹션이 보이는 동안만 붙고, 다음 섹션 머리말이 올라오면 밀려 나간다.

## merge queue 단계는 일정이 바뀌었을 때만 보드를 깨운다 (2026-11-03)

- `GoalMerges`의 단계(`runFor`)는 끝날 때마다 그 Goal의 보드를 poke했다. 보드는 다시 보며 같은 단계를 `offer`하고, 단계는 또 poke했다. 판단 대기(`AwaitingDecision`), 사용자 checkout 변경 대기(`WaitingWorktree`), head가 그대로인 검증 실패(`VerifyFailed`)에서는 이 고리가 쉬지 않고 돌았다. 칸반 테스트에서 500ms에 보드가 247번 깨어났다.
- 이제 단계 앞뒤의 Goal 일정(대상 브랜치, `upstream_pending`, merge 상태, 검증한 head)을 비교해, 바뀌었거나 단계가 재시도를 넘겨 멈췄을 때만 poke한다. 아무것도 바꾸지 않은 단계를 바로 다시 돌려도 결과가 같기 때문이다.
- 기다리는 상태는 다른 신호로 이어진다. 사람의 답은 답 API가 poke하고, 카드 변화는 카드 이벤트가, 사용자 checkout 정리는 보드 poll(5초)이 깨운다. 그래서 `WaitingWorktree`는 checkout을 정리한 뒤 다음 poll까지 최대 한 주기를 기다린다.
- interruption으로 끝난 단계는 poke하지 않는다.

## 입력 중인 글은 입력창만 구독한다 (2026-11-03)

- 채팅 패널이 draft atom을 직접 읽어서, 글자 하나마다 패널 전체(대화 기록, 작업 패널, 승인, 컨텍스트 표시와 그 훅)가 다시 렌더됐다. 대화가 길고 패널이 많을수록 키 입력이 느려졌다.
- 이제 입력창(`DraftComposer`)만 글을 구독한다. 패널은 draft를 쓰기만 하고, 보낼 때와 편집을 저장할 때 입력창이 넘긴 글을 받는다. 대기열 메시지를 편집하는 글도 편집 상태가 가진 atom에 두고, 패널이 편집이 끝날 때까지 마운트해 입력창이 잠시 사라져도 글이 남는다.
- 측정(dev 빌드, 메시지 20개인 실제 세션): 키 하나의 처리 시간 중앙값이 5.5ms에서 2.9ms로 줄었다. 남은 비용은 입력창 자체이고 대화 길이와 상관없다. `chat-panel.browser.tsx`가 키 입력 중 패널 렌더가 0인지 확인한다.

## 중단된 임베딩 요청은 worker를 끄지 않고 진행 중인 호출을 기다린다 (2026-11-03)

- 임베딩 요청이 interrupt되면 호스트가 worker를 바로 `terminate()`하고 다음 요청에서 모델을 새로 올렸다. ONNX 세션 호출 도중 스레드가 멈추면 onnxruntime-node가 멈추는 worker에 JS 예외를 던지지 못해 C++ 예외로 `std::terminate`가 불리고, 백엔드 프로세스 전체가 SIGABRT로 죽었다(2026-11-03 12:14 크래시 리포트, `Napi::Error::ThrowAsJavaScriptException`).
- 이제 worker 호출은 interrupt 없이 끝까지 돌고, 중단된 요청은 호출이 끝난 뒤(최대 한 배치) permit을 놓는다. worker와 올라간 모델은 다음 요청이 그대로 쓴다. native 검색 worker가 중단된 호출의 슬롯을 실제 완료 전까지 놓지 않는 것과 같은 방식이다.
- worker 교체는 load 실패·worker 유실 때만 하고, 종료는 Scope의 `NodeWorker` 정상 종료(5초 뒤 강제 종료)가 맡는다. 그래서 `ModelSession.terminate`를 지운다.

## 모델 실패 문구에 HTTP 상태와 오류 종류를 붙인다 (2026-11-03)

- 2026-11-03 리포트(openai-compatible, run 6개 모두 실패)에는 "The provider rejected the request."만 남아 원인을 가를 수 없었다. 이 문구는 `InvalidRequestError`로, 호환 클라이언트가 HTTP 400·404·409·422를 모두 이것으로 바꾸고, 앱이 보내기 전에 거절하는 빈 user 메시지·structured output 요청도 같다. 로그도 reason 태그만 남겨 상태를 몰랐다.
- 이제 `shownReason`이 응답 상태와 공급자 오류 본문의 `type`·`code`를 덧붙인다: `The provider rejected the request. (HTTP 400, exceed_context_size_error)`. `type`·`code`는 64자 이하 식별자(`[A-Za-z0-9_.-]`)일 때만 쓰고, 상태와 같은 code(llama.cpp)는 뺀다. 공급자 message·URL·본문은 여전히 넣지 않는다. 이 문구가 run 행의 오류 상세이고 리포트 번들의 `error.detail`이 된다.
- 리포트 페이지에서 OTel 정보를 함께 보내는 안은 이번에 하지 않았다. 아래 "실패한 span만 메모리에 모은다"로 이어졌다.

## 실패한 span만 메모리에 모아 결함 알림과 리포트에 붙인다 (2026-11-03)

- 리포트로 실제 대응하려니 span·trace 없이는 근거가 부족했다. 목적은 크래시·결함 때 Discord webhook으로 근거를 보내는 것이다.
- `failedSpansLayer`(`runtime/failed-spans.ts`)가 설치본에서도 항상 켜진 tracer로 OTLP(또는 기본) tracer를 감싼다. 성공한 span은 끝나는 즉시 버리고, 실패로 끝난 span만 **메모리에만** 모은다. 디스크에는 남기지 않으므로 재시작하면 사라진다. OTLP·devtools로 내보내는 동작은 그대로다.
- 남기는 것: 부모 span 이름 경로(최대 8단계), 실패 태그(`failure-tag.ts`의 이름, 예: `AiError:InvalidRequestError`), 끝난 시각, 걸린 시간, 숫자·불리언 속성(최대 16개). 문자열 속성(SQL 원문, URL, 공급자 텍스트)과 오류 메시지·stack은 남기지 않는다. 같은 실패가 부모 span으로 올라가며 반복되면 시작된 span에서 한 번만 남긴다.
- 상한: span 200개, 30분. run과 trace의 짝은 run 500개까지 기억한다. run span은 `context_agent.run_id` 속성으로 run id를 알리고, 이 속성은 내보내는 tracer에 전달하지 않는다.
- 결함 알림(Discord webhook)에는 결함이 난 trace의 실패 span을 최근 6개까지 stack 앞에 `실패 span:` 줄로 붙인다. 사용자 리포트 번들은 version 2로 올리고 run마다 `failedSpans`(최근 20개)를 담는다. 미리보기와 진단 요약에도 보이고, 실패 span이 있는 run은 실패한 run으로 친다.

## 답 도중 끊긴 호환 연결은 `Disconnected`로 실패한다 (2026-11-03)

- 2026-11-03 GLM 서버(LiteLLM→vLLM) 세션의 run이 "The provider's answer could not be read."로 반복해 죽었다. 같은 순간 다른 요청은 `ECONNRESET`·`ETIMEDOUT`으로 끊겼다. 답을 받는 중 소켓이 끊기면 effect http가 body 읽기 실패를 `DecodeError`로 만들고, 호환 클라이언트가 이를 `InvalidOutputError`로 바꿔 연결 문제가 읽을 수 없는 답으로 보였다. transport 코드도 로그에 남지 않았다.
- 이제 응답 body를 읽다 transport 코드와 함께 끊기면 그 코드를 로그에 남기고(`Compatible API connection closed before the answer finished: UND_ERR_SOCKET`) body를 그 자리에서 끝낸다. 스트림이 finish_reason(또는 usage 꼬리)도 `[DONE]`도 없이 끝나면 `CompatibleRunRequestFailed`의 `Disconnected`로 실패하고, 화면과 run 행에는 코드 없이 같은 문장이 남는다(2026-12-24 대체: 코드 `provider_interrupted`가 붙는다). `[DONE]`까지 왔는데 finish_reason이 없으면 서버가 끝낸 답이라 이전처럼 `InvalidOutputError`다.
- 채팅 run의 자동 재시도는 이번에 하지 않았다. 재시도한다면 3회로 하자는 안과 타임아웃을 늘리는 안을 고민 중이다.

## worker 스레드의 실패 span도 같은 trace로 owner에 모은다 (2026-11-03)

- 임베딩·형태소·네이티브 검색·코드·imports·sandbox worker 안의 실패는 owner의 recorder에 남지 않아, 리포트에서 run과 이어 보지 못했다.
- trace는 이미 이어져 있었다. Effect RPC 클라이언트가 요청마다 `traceId`·`spanId`·`sampled`를 실어 보내고, worker의 RPC 서버가 `Tracer.externalSpan`으로 그 부모를 이어 받는다. 빠진 것은 worker 메모리에 쌓인 실패 span을 owner로 가져오는 길뿐이었다.
- `workerFailedSpansLayer`를 worker 진입점 6개의 프로그램 전체에 제공한다(`Effect.provide(Layer.launch(server), …)`). owner와 같은 recorder지만, 실패 span을 자기 메모리에 두지 않고 `BroadcastChannel("context-agent/failed-spans")`로 보낸다. 같은 프로세스의 스레드 사이라 새 전송 수단이나 RPC 프로토콜 변경이 없다. 채널은 `unref()`하고 layer가 끝날 때 닫는다.
- owner의 `failedSpansLayer`만 채널을 받는다(worker는 받지 않아 메아리가 없다). 받은 span도 같은 상한(200개·30분)을 쓰고, trace 안에서는 끝난 시각 순으로 정렬해 worker span이 owner span 사이 제자리에 놓인다. 채널로 온 값은 스키마로 검사해 모양이 다르면 버린다.
- 한계: worker가 보내기 전에 죽으면 그 span은 없다. 전달은 비동기라, 실패 직후 바로 만든 리포트에는 worker span이 아직 안 들어 있을 수 있다.

## leave-out은 진행 중인 run을 빼지 않고, 도구 출력을 메시지보다 먼저 비운다 (2026-11-04)

- 2026-11-03 GLM-5.3-Flash(창 100k) 세션의 이어가기 run이 1시간 동안 도구를 1,223번 부르고 파일은 하나도 고치지 않았다. 대화는 메시지 15,478개였고, 모든 요청이 leave-out 단계였다. 55%(55k)를 넘으면 최근 절반(27.5k)만 남기는데, 그 경계가 진행 중인 run 안까지 들어왔다. 모델은 run을 시작한 지시와 방금 읽은 결과를 잃고 다시 읽었고, 다시 읽은 것이 또 밀려났다. 끝에는 없는 id로 `read_tool_result`를 294번 불렀다.
- 원래 의도와 어긋났다. 2026-09-17 결정은 진행 중인 run의 도구 결과를 그대로 두고, 55% leave-out은 오래된 메시지를 빼는 마지막 수단이었다. 사용자가 정한 압축 방식도 "도구 출력부터 없애기"였다. 당시 창(272k)에서는 run 하나가 남길 몫(약 71k)을 넘는 일이 드물어 드러나지 않았다.
- 이제 55%를 넘으면 최근 절반까지 이 순서로 줄인다.
  1. run 앞의 도구 출력을 오래된 것부터 포인터로 바꾼다. 남아 있는 것은 직전에 답한 턴의 출력뿐이다.
  2. 그래도 넘치면 run 앞의 오래된 메시지를 표시 뒤로 뺀다. 진행 중인 run(마지막 user 메시지부터)은 빼지 않는다.
  3. 그래도 넘치면 run 안의 도구 출력을 오래된 것부터 포인터로 바꾼다. 마지막 단계의 결과는 그대로 보낸다.
- 포인터는 run이 답을 마친 뒤 답한 출력 비우기가 만드는 것과 같은 문구(`clearedOutput`, 노드 id와 `read_evidence` 안내)다. 결과마다 한 번만 바뀌므로 그 앞의 요청 prefix는 캐시에 남는다. 호출과 assistant 글은 남아 모델이 이미 한 일을 안다.

## history 저장은 이 writer가 퍼블리시한 그룹 중 바뀐 것만 인코딩해 쓴다 (2026-11-04)

- 2026-11-03 dev 서버에서 이벤트 처리가 느려 CPU 100%로 보였다. 메시지 15,478개(42MB) 세션의 run이 단계마다 `saveThread`를 불렀고, 그때마다 history projection이 그룹 7천여 개를 모두 인코딩하고 SQL 6,304문을 실행했다. 저장 138번의 평균은 381ms였다. SQLite가 메인 스레드에서 동기로 돌아서, 그동안 다른 요청과 이벤트가 기다렸다.
- `docs/performance-history-pagination.md`도 "저장 때 projection 전체 교체"를 남은 일로 적어 두었다. 그룹 단위 투영의 목적은 읽기를 페이지만큼으로 줄이는 것이었고, 쓰기도 바뀐 만큼만 하는 것이 같은 방향이다.
- 이제 퍼블리시마다 `chat_history_projection.publication`에 새 UUIDv4를 남긴다. `historyProjection` 인스턴스는 최근에 저장한 스레드 4개의 퍼블리시(id와 그룹)를 기억한다. 다음 저장에서 DB의 publication이 기억한 id와 같으면 그 그룹이 행에 그대로 있다고 보고, 같은 ordinal에 같은 id와 같은 메시지를 가진 그룹은 인코딩하지도 쓰지도 않는다. 행 identity도 기억에서 가져와 읽지 않는다.
- 메시지 비교는 필드 값의 `===`다. id 없이 저장된 메시지(도구 결과 등)는 정규화할 때마다 id를 단 새 복사본이 되므로 객체로는 비교할 수 없다. 같은 원본의 복사본은 필드 값이 모두 같다.
- 롤백된 퍼블리시는 이전 publication을 남기므로 기억과 어긋나고, 그러면 처음처럼 행을 읽어 쓴다. 이 판단은 README의 "단일 프로세스가 DB를 소유한다"에 기댄다. 시작·임포트의 `prepare`는 메시지를 새로 디코드하므로 기억하지 않는다.
- 측정(해당 세션 thread, 메모리 DB): 다음 저장 464ms → 약 260~350ms. 남은 비용은 thread 전체 인코딩(약 130ms)과 42MB 쓰기, `publishIfCurrent`의 원문 비교, 정규화·그룹화(약 50ms)다. thread를 통째로 다시 쓰는 구조는 이번 범위가 아니다.

## 비밀 정리는 쓰인 행만 다시 읽는다 (2026-11-04)

- 2026-11-03 dev 시작 뒤 redaction worker가 CPU 53초를 썼고, 그중 44초가 secretlint였다. 2026-09-16 결정은 대화 기록·승인 요청 같은 컬럼 테이블을 "행 수가 적다"며 시작마다 전부 훑게 했다. 이 기기에서 대화 846개가 560MB였고, JSON을 풀면 문자열 109만 개였다(노드 전체는 485MB). sweep은 이를 시작마다 메인 스레드에서 200행씩 읽어 worker로 보냈고, worker는 문자열마다 secretlint를 한 번씩 돌렸다. 호출마다 preset을 다시 등록하는 고정 비용은 0.027ms라, 이것만 약 29초다.
- 시작마다 전부 훑은 이유는 그대로다. 이 테이블들은 행 안에서 다시 쓰이고, 들어오는 길에서 다 가리지 않는다(사용자가 붙여 넣은 키는 그 턴의 모델에게 보낸 그대로 남는다). 그래서 위치 대신 쓰인 행을 기록한다.
- 컬럼 테이블 6개의 INSERT와 해당 컬럼 UPDATE 트리거가 `secret_sweep_changes`에 행과 쓰기 횟수를 남긴다. sweep은 표시된 행만 읽고, 쓰기 횟수가 읽을 때와 같을 때만 그 행을 잊고 가린 값을 쓴다. 읽은 뒤 저장된 대화를 sweep이 옛 내용으로 덮어쓰던 경쟁도 이걸로 막힌다. 사이에 쓰인 행은 표시가 남아 다음 시작에 읽는다.
- 이 탐지기 버전의 진행 기록이 없는 테이블은 sweep 전에 모든 행을 표시한다. 마이그레이션이 컬럼 테이블의 진행 기록을 지우므로 업그레이드 뒤 첫 시작은 한 번 전부 읽고, 그다음부터는 지난 시작 뒤 쓰인 행만 읽는다. `sweepVersion`을 올릴 때도 같다.
- secretlint 호출을 여러 문자열로 묶는 안은 하지 않았다. 묶은 문자열 경계를 넘는 탐지(개인 키 블록 등)를 나눠야 하고, 읽는 양이 줄면 고정 비용도 같이 준다.

## Effect를 npm 4.1.2로 올리고 crypto 서비스를 `effect/crypto`로 옮긴다 (2026-11-04)

- 사용자 결정: 버전업은 확정이다. Effect 패키지(catalog 6개)를 pkg.pr.new preview(4.0.3, `844a77b`)에서 npm 4.1.2로 올린다. 2026-10-11 "공식 Effect preview" 결정의 pkg.pr.new 고정을 대체한다. registry에서 받게 되었으므로 2026-10-17에 저장한 `blockExoticSubdeps: false`를 지운다. `@effect/tsgo`는 0.53.3에 둔다.
- pnpm patch를 4.1.2로 옮긴다. 4.1.2에 들어온 `FileSystem.lstat`과 겹치는 부분은 지운다. `openDirectory`, `statDescriptor`, `File.Info.mtimeNs`·`ctimeNs`, `ChildProcess`의 `windowsVerbatimArguments`·`exitStatus`, `NodeHttpServer.createServer`는 남긴다. 4.1.2의 `File.Info`는 `dev`가 bigint이고 `ino`·`nlink`가 `Option<bigint>`이라, hard link 검사는 `1n`과 비교한다.
- `effect`의 `Crypto` 서비스가 없어지고 `effect/crypto`의 `SecureRandom`(난수·UUID)과 `Digest`(해시)로 나뉘었다. id만 만드는 곳은 `SecureRandom`, 해시만 쓰는 곳은 `Digest`를 요구한다. 둘 다 쓰는 곳(PKCE, 키체인 조각, 첨부, 파일 쓰기)은 둘을 요구한다. `NodeServices.layer`에는 이제 crypto가 없다. 앱 런타임(`nodePlatformLayer`)은 이미 `NodeCrypto.layer`를 넣는다. `NodeServices.layer`만 쓰던 테스트·eval·패키징 스크립트에는 `NodeCrypto.layer`를 더한다. 브라우저는 `SecureRandom.make`로 Web Crypto 난수를 감싼다.
- 새 `uuidV4`·`uuidV7`·`randomBytes`·`digest`는 실패하지 않는다. 그래서 이 호출에 붙어 있던 `orDie`·`mapError`·`catchTag("PlatformError")`를 지운다. `mapError`를 남기면 일어날 수 없는 오류가 타입에 남는다. 그 실패만 나타내던 이유도 지운다.
  - `ProjectHostReason.IdentityFailed`
  - `ImageMediaUnavailable`의 `run_id_failed`
  - `OpenAICompatibleFailed`의 `account_id`
  - `BtwStorageFailed`의 `create_thread`
  - 칸반 route의 `PlatformError`(카드 id 생성)와 응답 코드 `platform_failed`
  - 리포트 id 해시의 `unhashed`
- `Schema.TaggedUnion`의 `match`는 결과 타입 인자를 받지 않는다. 첫 타입 인자가 handler 객체다. `match<R>(…)` 호출은 타입 인자를 빼고, 결과 타입이 필요한 곳은 handler나 함수의 반환 타입에 적는다.
- `SqlClient.make`에 `driver`가 필수가 되었다. 앱의 두 어댑터는 공식 `@effect/sql-sqlite-node`가 아니므로 `"memory-agent-sqlite"`(`sqliteDriver`)라는 이름을 쓴다. `sql.insert`는 빈 배열을 받지 않는다. 그래서 여러 행을 넣는 곳은 `Array.match`로 빈 경우를 먼저 가른다.
- AiError에 `InvalidResponseError`(공급자 응답 형식 불일치)가 생겨 실패 문구 표에 넣는다. `@effect/ai-openai-compat`는 오류 종류·코드를 `metadata["openai-compat"]`에 둔다(전에는 `openai`). 실패 문구가 그 키를 읽는다.
- `HttpApiSchema.status`는 상태를 키 어노테이션에 둔다. `refusalStatusIn`은 일반 어노테이션이 없으면 `Schema.resolveAnnotationsKey`에서 읽는다. 그러지 않으면 모든 거부가 500이 된다.
- `Semaphore`는 이제 순서를 지킨다. 기다리는 fiber가 있으면 permit을 막 놓은 fiber도 그 뒤에 선다. 호환 설정의 "갱신 중 모델 선택" 테스트는 이 차이에 기대고 있었다. 갱신 helper는 연결·모델 저장·모델 삭제 세 번의 permit이고, 선택은 연결과 모델 저장 사이에 돈다. 2026-10-04의 계약("동시 갱신·모델 선택은 한 permit에서 직렬화")은 그대로라, 테스트는 키 쓰기 중에 선택이 끝나지 않는 것과 그 뒤의 결과를 본다.
- 2026-10-18의 "`@effect/sql-sqlite-node`는 `effect ^4.0.5`를 요구하므로 쓰지 않는다"는 이유는 이번 상향으로 없어진다. 2026-10-18 남은 `node:*` 목록의 "별도 네이티브 패키지라 SEA 제약과 맞지 않는다"도 지금은 맞지 않는다. 공식 드라이버는 4.0.2부터 `node:sqlite`를 쓰고 의존성이 없다. 공식 드라이버로 바꿀지는 따로 정한다.
- `vp run typecheck`의 오류·경고는 상향 전 main과 같은 목록이다(오류 43개).

## 대화 transcript는 revision으로 최신 여부를 가린다 (2026-11-04)

- history 투영의 `publishIfCurrent`는 `chat_threads.messages`를 퍼블리시할 원문 문자열과 통째로 비교했다. 42MB 대화에서 저장마다 약 12ms였고, writer는 이 비교만을 위해 원문 문자열을 넘겨야 했다. transcript를 메시지 행으로 옮기면(다음 단계) 비교할 원문 문자열 자체가 없다.
- `chat_threads.revision`을 둔다. transcript를 바꾸는 쓰기(행 INSERT, `UPDATE OF messages`)마다 트리거가 새 값을 준다. 투영은 그룹을 만든 transcript의 revision을 받고, thread가 아직 그 revision일 때만 퍼블리시한다. writer(`RunStore.saveThread`)는 upsert 뒤 같은 트랜잭션에서 revision을 읽어 넘기고, 시작·임포트 준비는 revision과 transcript를 한 문장으로 읽는다.
- revision은 thread마다 세지 않고 모든 thread가 함께 쓰는 카운터(`chat_revision_counter`의 한 행, `last_revision`)에서 받는다. thread별 `+1`이면 지운 뒤 다시 저장된 같은 id의 thread가 예전 revision을 다시 가질 수 있다. 그러면 그 revision으로 만든 옛 그룹이나 기억한 배열을 새 transcript의 것으로 믿게 된다. 카운터 하나에서 받으면 thread id와 revision이 늘 한 transcript를 가리킨다. 이 단계 전에 쓰인 thread는 0이고, 카운터는 1부터 준다.
- 0.0.13 writer(`INSERT INTO chat_threads VALUES (?, ?, ?)`)가 깨지지 않게 `chat_threads`를 3열로 두던 제약(2026-10-07)은 끝낸다. 릴리즈 빌드는 자기보다 새 `user_version`을 열지 않으므로(`NewerThanBuild`, 0.0.13도 같다) 옛 writer가 이 DB에 쓸 길이 없다. 테스트의 "released writer"는 투영을 바꾸지 않는 다른 writer(`tests/support/chat-thread.ts`의 `writeThread`)로 바꾼다.

## 대화 transcript를 메시지 행에 저장한다 (2026-11-04)

- `chat_threads.messages`는 대화 하나의 메시지 전체를 JSON 배열 하나로 담았다. 저장마다 배열 전체를 인코딩해 다시 썼고, 42MB 대화의 저장 한 번이 약 491ms, WAL 45MB였다. 저장 한 번이 붙이는 메시지는 대개 1~10개다(사본 측정: 42MB 대화의 run 114개, 저장당 새 메시지 p50 2, p90 9.3).
- 메시지 한 개를 한 행으로 둔다: `chat_thread_messages(thread_id, seq, message)`. `seq`는 대화 안 순번(0부터)이다. `chat_threads.messages` 열은 지운다. 남겨 두면 옛 SQL이 남았을 때 조용히 빈 값을 읽고, 지우면 오류로 드러난다.
- 이름은 사용자와 정했다. 표 이름은 행 하나가 무엇인지를 복수로 쓴다(`chat_threads`, `chat_thread_messages`). 한 대화에 딸린 표는 `chat_thread_`로 시작한다. 행이 늘 하나뿐인 표는 단수다(`chat_revision_counter`). 열은 값 하나면 단수, 목록이면 복수다. `order`는 SQL 예약어라 쓰지 않고, 이 DB가 같은 뜻으로 쓰는 `seq`(`queued_messages.seq`)를 쓴다.
- 메시지 안은 JSON으로 둔다. 역할마다 모양이 다르고 안에 배열이 겹친다(content 파트, `toolCalls`, `thinking`). 메시지를 읽는 곳(모델 요청, 화면, handoff)은 모두 메시지를 통째로 쓴다. 열로 풀면 자식 표가 생기고 읽을 때마다 JOIN으로 조립해야 하며, `StoredMessage`에 필드가 생길 때마다 마이그레이션이 필요하다. 바이트는 `json_valid`가, 모양은 디코드할 때 Schema가 검사한다.
- `RunStore.saveThread(threadId, messages)`의 인터페이스는 그대로다. 한 트랜잭션 안에서 저장본을 읽어 디코드하고, 메시지마다 `Schema.toEquivalence(StoredMessage)`로 비교한다. 처음 달라진 순번부터 행을 지우고 그 뒤 메시지를 500행씩 넣는다. 다른 writer(비밀 정리)가 바꾼 행도 이 비교에서 달라져 run의 내용으로 다시 쓰이고, INSERT 트리거로 다음 sweep에 다시 가려진다(전체를 다시 쓰던 때와 결과가 같다). 이 단계에서는 저장마다 저장본 전체를 읽고 디코드한다(42MB 대화에서 약 180ms). 정확성을 먼저 두고, 읽은 배열을 기억해 비교를 줄이는 일은 다음 단계에서 한다. WAL은 저장마다 수십 KB로 준다.
- 읽기는 순번 순서로 `group_concat`해 만든 JSON 배열 하나를 이전처럼 디코드한다.
- revision: 메시지 행의 INSERT·UPDATE·DELETE 트리거가 카운터에서 thread의 새 revision을 받는다. thread 행 INSERT 트리거는 그대로 둔다. 투영은 `chat_threads`의 `UPDATE OF revision` 트리거로 무효화한다(런타임 DDL).
- 비밀 정리 대상은 `chat_thread_messages.message`가 된다. 한 batch는 대화 200개(최대 53MB씩)가 아니라 메시지 200개다. 아직 읽지 않은 대화의 표시는 그 대화의 메시지 행 표시로, 진행 기록은 새 이름으로 옮긴다.
- 대화를 지우면 메시지 행은 FK cascade로 지워진다. `INSERT OR REPLACE INTO chat_threads`는 쓰지 않는다. REPLACE는 부모 행을 지워 메시지 행을 모두 cascade로 지운다.
- 마이그레이션은 `json_each`로 옮긴다. 원소마다 JSON 텍스트가 들어가고(객체·배열은 SQLite가 공백 없이 쓴다), 순번대로 이어 붙이면 원래 배열이 된다. 사본(대화 846개)에서 모든 대화가 원문과 바이트까지 같았다. 시간은 약 8초, WAL 633MB, 파일 +684MB였다. 비는 약 594MB는 freelist로 남아 나중에 다시 쓰인다. 투영 무효화 트리거를 데이터를 옮기기 전에 지우고, 옮기는 일은 revision을 주지 않으므로 준비된 페이지는 그대로 준비된 상태다. 배열이 아닌 transcript는 옮기지 않는다(쓴 writer가 없다).
- TanStack 단계(`migrateTanStackRows`)는 그 단계에서만 돈다. golden 테스트가 지금 DB에 그 단계를 다시 돌리던 것은, 변환 함수가 지금 행을 바꾸지 않는지 보는 것으로 바꾼다. `tools/chat-store-check`는 이 단계 전의 DB(릴리즈 0.1.1 이하) 사본에만 쓴다.
- 이전 빌드는 새 `user_version`을 열지 않으므로 코드만 되돌려서는 롤백할 수 없다. dev는 첫 시작 전에 DB를 백업하고, 필요하면 백업으로 되돌린다. 릴리즈 뒤에 되돌린다면, 메시지를 이어 붙여 열을 다시 채우는 단계를 하나 더 둔다.

## RunStore는 읽고 쓴 대화를 revision과 함께 기억한다 (2026-11-04)

- 메시지 행으로 옮긴 뒤에도 `saveThread`는 저장마다 저장본 전체를 읽고 디코드했다. 53MB 대화(메시지 8,760개)에서 기억이 없을 때 저장 한 번은 약 700ms였다.
- `RunStore`는 최근에 읽거나 저장한 대화 4개를 `{threadId, revision, messages}`로 기억한다. `thread()`는 `SELECT revision` 하나로 대화가 아직 그 revision인지 보고, 그렇다면 기억한 배열을 돌려준다. 아니면 행을 읽어 디코드한다. `saveThread`도 이 `thread()`를 기준으로 비교한다.
- revision은 전역 카운터에서 받으므로 thread id와 revision이 같으면 transcript도 같다. 다른 writer가 행을 바꾸면(비밀 정리, 다른 프로세스) 트리거가 새 revision을 주므로 기억은 맞지 않게 되고 다시 읽는다.
- 롤백된 트랜잭션은 카운터도 되돌리므로, 그 revision은 다음 변경이 다시 받는다. 그래서 기억은 커밋한 뒤에만 남긴다(`SqlClient.afterCommit`). 바깥 트랜잭션이 롤백되면 savepoint 안의 저장이 남긴 기억도 버려진다.
- 저장이 남기는 기억은 run이 넘긴 객체가 아니라 읽기가 디코드할 값이다. 앞부분은 기준 배열의 메시지를 그대로 쓰고, 새로 쓴 메시지는 쓴 JSON 텍스트를 디코드한다. run의 메시지 객체에 저장 모양에 없는 필드가 붙어 있어도, 기억에서 나온 값과 재시작 뒤 읽은 값이 같다.
- 같은 revision을 이미 기억했으면 새 디코드로 덮지 않는다. 이미 넘겨준 배열의 메시지가 다음 저장에서 참조 비교로 바로 같다고 판정된다. 더 새 revision이 있으면 오래된 것도 남기지 않는다. 커밋된 revision은 늘어나기만 한다.
- 4개는 run 하나와 그 subagent 몇 개, 방금 연 대화를 덮는다. 더 많은 대화가 동시에 돌면 밀려난 대화는 이전처럼 행을 읽는다. 기억한 배열은 run이 이미 메모리에 들고 있는 것과 같은 크기다.
- 사본 측정(53MB 대화): 기억된 `thread()`는 0.27ms였고, 기억이 없으면 467ms였다. 기억이 있는 저장은 31~50ms, 밀려난 뒤의 저장은 700~750ms였다. 남은 시간 대부분은 history 투영의 `replace`이고, 프로세스의 첫 저장은 투영 전체를 다시 묶어 약 1초가 걸린다. 이 시간은 투영을 메시지 행에 흡수하는 단계에서 다룬다.

## 화면 메시지는 transcript 구간으로 저장한다 (2026-11-04)

- history 투영(`chat_history_projection`, `chat_history_groups`)은 화면 메시지마다 그 메시지들의 사본을 JSON 배열로 따로 들고 있었다. 대화 846개에 636MB였고, 저장마다 커지는 마지막 그룹을 다시 썼다. 53MB 대화의 저장은 기억이 있어도 31~50ms였고 대부분이 투영이었다. 비밀 정리는 transcript만 가리고 사본은 가리지 않았다. 그래서 정리할 때마다 revision이 바뀌어 페이지가 not-ready가 됐다.
- 화면 메시지는 늘 transcript의 연속 구간이다. 붙는 대상은 늘 마지막 화면 메시지이기 때문이다(사용자 메시지에서 끊기고, assistant 세그먼트와 tool 결과는 앞 assistant에 붙는다). 그래서 사본 대신 구간의 시작만 둔다. `chat_thread_display_messages(thread_id, seq, display_id, first_message_seq)`이고, 구간은 다음 행의 `first_message_seq` 전까지다. 페이지는 자기 화면 메시지의 메시지 행만 `group_concat`으로 읽는다. 두 투영 표는 지운다.
- 이름은 사용자와 정한 규칙을 따른다. 대화에 딸린 표라서 `chat_thread_`로 시작하고, 행 하나가 화면 메시지 하나라서 `display_messages`다. `ordinal`·`ui_id`는 `seq`·`display_id`로 바꾼다. 최신 여부는 `chat_threads.display_revision`(행을 만든 revision)과 `display_format`(만드는 규칙의 판, 지금 1)으로 본다. `display_revision = revision`이면 최신이다.
- 저장은 처음 바뀐 메시지가 든 화면 메시지부터만 다시 묶는다. 화면 메시지를 시작하는 메시지가 무엇을 시작하는지는 그 메시지만으로 정해진다(사용자는 언제나 시작, 시작하는 assistant는 앞을 보지 않고, 시작하는 tool은 앞에 assistant가 없을 때뿐이다). 그래서 `from` 앞에서 시작하는 마지막 화면 메시지와 그 앞은 그대로 두고, 그 첫 메시지부터 다시 묶는다. 저장 전에 화면 메시지가 최신이 아니었으면(다른 writer) 처음부터 만든다.
- id 규칙은 옛 투영과 같다. 화면 id는 첫 메시지의 id다. 없으면 `stored:{threadId}:{seq}`이고, 쓰였으면 `:fallback:{n}` 중 처음 빈 것이다. 만든 id는 thread의 어느 메시지에 실린 id도 피한다. TanStack 때 화면 id가 tool 메시지 id로 되돌아와 저장된 대화가 있다(사본의 한 대화에서 1,283개). 옛 레거시 id(`history-legacy-…`)와 남겨 둔 커서 재사용 규칙은 없앤다. 준비된 페이지는 마이그레이션이 id를 그대로 옮기므로, 새로 만들 때만 새 규칙이 쓰인다.
- 충돌 정책: 남겨 둔 화면 메시지의 id는 다시 매기지 않는다. 새 메시지의 id가 이미 쓰였으면 새 메시지가 fallback id를 받는다. 옛 투영은 충돌하면 퍼블리시하지 않았다. 그래서 그 대화는 다음 시작까지 페이지를 잃었다(`id-collision`). 이제 충돌로 페이지를 잃지 않는다.
- 비밀 정리: 메시지 행 UPDATE 트리거는 각 메시지의 role과 id가 그대로면 `display_revision`도 새 revision으로 옮긴다. 화면 메시지 행은 role과 id로만 정해지므로 그대로 맞다. 페이지는 가려진 글을 행에서 읽는다. 그래서 정리 뒤에 페이지가 not-ready가 되던 일이 없어진다. id가 바뀐 UPDATE는 최신이 아니게 되고, 다음 저장이나 시작 때 다시 만든다.
- 화면 메시지 행은 transcript와 같은 트랜잭션에서 쓰고, 최신 여부는 revision으로만 본다. 그래서 퍼블리시 id(`publication`, UUIDv4)와 그것을 기억해 비교하던 규칙, `NodeCrypto` 의존을 없앤다. 롤백된 저장은 화면 메시지 행도 함께 되돌린다.
- 페이지 읽기에서 다시 만들지는 않는다(시작·임포트 때만 `prepare`). 다시 만들기는 메시지 행의 role·id만 `json_extract`로 읽고 디코드하지 않는다.
- 마이그레이션: 준비된 thread 중 그룹이 메시지를 순서대로 정확히 덮는 것만 옮긴다(순번이 0부터 이어지고, 메시지 수 합이 transcript와 같고, id가 비지 않음). 첫 메시지 순번은 앞 그룹들의 메시지 수 합이다. 메시지가 없는 thread는 바로 최신으로 둔다. 나머지는 시작할 때 다시 만든다. 앱이 투영 표를 만든 적 없는 DB도 같은 단계를 지나도록, 표를 `IF NOT EXISTS`로 먼저 만든다.
- 사본 측정(대화 846개, 그룹 48,885개):
  - 이 브랜치의 마이그레이션 전부(revision, 메시지 행, 화면 메시지)가 13.7초였다. 846개가 모두 최신이 됐고, 그룹 id 48,885개가 모두 그대로 옮겨졌다.
  - 그 뒤 846개를 모두 새 규칙으로 다시 만들면 1.4초였다. 48,885행이 옮긴 것과 id·순서·시작 위치까지 같았다.
  - 53MB 대화의 기억이 있는 저장은 31~50ms에서 1.6~2.9ms로, 기억에서 밀려난 저장은 700ms에서 445ms로 줄었다.
- 되돌리기: 이전 빌드는 자기보다 높은 `user_version`의 DB를 열지 않는다. 이 단계는 투영 표도 지운다. 그래서 이전 빌드로 돌아가려면 마이그레이션 전 DB 백업이 필요하다.

## native 검색 owner의 시작 한도를 15초로 늘린다 (2026-11-04)

- 전체 테스트가 돌 때마다 다른 파일 몇 개가 `NativeOwnerFailed: startup-timeout`(`VectorIndexError: Vector index open failed.`)으로 실패했다. 따로 돌리면 통과해서, 지금까지는 부하에 따른 flaky로만 적어 왔다(2026-10-29~11-03 기록).
- 원인: host는 worker를 띄운 뒤 `Open` 답을 2초까지만 기다렸다. 이 2초에는 worker가 모듈을 읽는 시간이 들어간다. checkout에서는 Node가 TypeScript 모듈 그래프를 컴파일하므로 이 시간이 길다.
  - 혼자 띄우면 `Open`까지 0.29~0.78초였다. CPU 프로파일에서 그중 83%가 ESM 모듈 로딩(컴파일, resolve, TS strip)이었다. 인덱스 로드(14MB)와 DB 열기는 작은 몫이다.
  - 8코어 기계에서 16개를 함께 띄우면 1.1~1.5초였다. 전체 테스트는 vitest worker 4개가 저마다 embed·Kiwi·native worker를 띄우므로, 2초를 넘는다.
  - 모듈 하나가 원인이 아니다. `database.ts`를 빼도 56ms만 준다.
- 한도는 15초로 늘린다. 이 한도가 막는 것은 답하지 않는 worker뿐이다. 다른 worker(embed, Kiwi, sandbox)에는 시작 한도가 아예 없다. 명령별 reply 기한(2초)은 그대로 둔다. 명령은 모듈 로딩을 포함하지 않는다.

## Goal run의 출력은 delivery 로그에만 둔다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 1번(같은 날). `workflow_run_events`는 표 866MB와 인덱스 356MB, 327만 행이었다(로컬 DB 사본).
- 원인: Goal run의 chunk를 두 번 썼다.
  - receipt(`chunk:N`, `boundRunRecorded`)로 한 번, page가 읽는 delivery 로그(`sdk-stream:v1:chunk:N`, `sqliteRunLog`)로 한 번, 같은 표에 썼다. 둘의 payload는 같았다(각 163만 행, 267MB).
  - receipt를 읽는 코드는 없었다. `workflowRunEvents.replay`는 테스트만 불렀다.
  - 두 쪽 다 지우지 않았다. 행마다 run id(36자)와 ISO 시각, kind를 품은 `event_key`가 반복됐다.
- 결정:
  - receipt를 없앤다. 출력은 delivery 로그에만 한 번 쓴다. 로그도 page가 읽기 전에 commit하므로, receipt가 맡던 "전달 전에 기록" 계약은 그대로다.
  - 로그를 전용 표로 옮긴다. `workflow_run_log_entries(cursor, run_id, event_json)`가 항목이고, `workflow_run_log_closures(run_id, closed_at)`가 끝 표시다. 재개 토큰 `sdk-stream:v1:{runId}:{cursor}`의 모양은 그대로다.
  - 보존: 메모리 run 로그와 같은 5분(`finishedLogTtl`)이다. 닫힌 지 5분이 지난 로그는 읽으면 `unknown_run`이다(메모리 로그가 sweep된 뒤와 같다). 항목은 다음 close나 시작 때 지운다. closure는 남긴다. 그래야 그 로그가 열린 로그로 보여 reader가 끝없이 기다리지 않는다.
  - 근거 가치(2026-10-29 "durable 행 보존 기준"): chunk는 transcript와 memory node에 있는 내용의 delta다. 에이전트도 사람도 이 행을 근거로 읽지 않는다. 그래서 운영에 필요한 동안만 둔다.
  - 재시작이 끊은 로그는 시작 때(`ChatState`) 그 시각으로 닫는다. owner가 SIGKILL로 죽은 뒤 다시 붙은 page는 transcript에 없던 부분 출력을 5분 동안 끝까지 읽고 끝난다. 전에는 이 로그가 끝내 닫히지 않아 reader가 1초마다 계속 읽었다.
  - 운영자 read recovery 취소 영수증(`operator:read-recovery:revoke:{receiptId}`)은 `owner_read_recovery_revocations(receipt_id)`로 옮긴다. 지금은 쓰는 코드가 없고, 릴리즈가 쓴 행만 admission 판정에 남는다.
- 2026-10-21 "compatible 어댑터의 run id와 bound run 전달 실패"의 `run_record_failed`는 더 생기지 않는다. 기록 실패는 일반 run과 같이 delivery 로그 실패(`Run log delivery failed`, `run_failed`)로 끝난다. 저장된 옛 run의 코드 문구는 남긴다.
- 마이그레이션: 모든 binding에 `closed_at = 0`인 closure를 넣고, 옛 chunk는 옮기지 않는다. 마이그레이션은 재시작 때 돌고 그때 열린 run은 없다. 그래서 옛 로그는 모두 오래전에 닫힌 것으로 둔다. 취소 영수증은 receipt와 맞는 것만 옮긴다. 그다음 `workflow_run_events`를 지운다.
  - 지운 공간은 파일에 빈 페이지로 남는다. 파일 크기를 줄이려면 `VACUUM`이 필요하다.
  - 사본 측정(327만 행): 이 단계는 0.88초, WAL 1.3MB였다. 1.28GB(313,369페이지)가 빈 페이지가 됐다.

## Workflow ledger는 행으로, 현재 상태는 최신 revision을 가리킨다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 2번(같은 날). 로컬 DB 사본에서 `workflow_state_revisions`는 924행, `session_workflows`는 61행이었다. 두 표는 39.4MB를 차지했다.
- 원인: 상태를 통째로 두 번 저장했다.
  - revision마다 상태 JSON 전체를 담았다. ledger는 늘기만 하는데, revision마다 그때까지의 ledger 전부를 다시 적었다. 세션의 사건은 1,443개였다.
  - `session_workflows`는 최신 revision의 상태 JSON을 한 번 더 담았다. 사본에서 둘은 모든 세션에서 같았다.
- 결정:
  - ledger 사건은 `workflow_ledger_events(session_id, sequence)`에 한 번씩 쓴다. 고치지 않는다(트리거).
  - revision은 phase, Goal JSON, Plan JSON, 가진 사건 수(`ledger_length`)를 갖는다. sequence는 1부터 빈틈없이 늘므로, revision의 ledger는 그 세션 사건의 앞 `ledger_length`개다.
  - `session_workflows`는 상태 대신 최신 revision id(`revision_id`)를 가리킨다.
  - 읽기는 `state-rows.ts`의 `revisionStateSql`이 행에서 전과 같은 JSON을 만든다. `decodeWorkflowState`와 골든 출력은 그대로다.
  - 저장은 저장된 사건 뒤의 것만 쓰고, revision을 넣고, 포인터를 옮긴다. 모든 저장은 같은 트랜잭션에서 읽은 상태의 ledger에 사건을 덧붙이므로 ledger가 줄지 않는다.
- Goal과 Plan은 JSON 스냅샷으로 둔다.
  - 같은 Plan 버전의 내용이 revision마다 다르다. 카드 상태와 근거는 버전을 올리지 않고 바뀐다. 사본에서 Plan 버전 97개 중 26개가 내용을 여러 개 가졌다. 그래서 `(session, version)`으로 Plan 행을 나누면 같은 버전을 다시 여러 행으로 적게 된다.
  - Plan step과 `kanban_cards`를 FK로 잇는 일은 목록 11번(칸반 프로젝트·세션 사본)에서 정한다.
- 마이그레이션:
  - 먼저, 최신 revision과 다른 현재 상태가 있으면 `legacy_current` revision으로 기록한다. 사본에는 없었다.
  - 사건은 세션의 최신 revision에서 옮긴다. 그다음 모든 revision의 ledger가 그 사건의 앞부분인지, sequence가 자리와 맞는지 검사한다. 하나라도 어긋나면 마이그레이션이 실패하고 DB는 그대로다.
  - revision에 열을 더해 채우고 `state_json`을 지운다. `session_workflows`는 포인터 표로 바꾼다.
  - revision 표는 `workflow_run_bindings`와 `workflow_new_goal_requests`가 참조한다. 그래서 다시 만들지 않고 `ALTER TABLE`로 바꾼다.
  - 사본 측정: 이 단계는 0.9초였다. revision 924개의 상태가 모두 원래 JSON과 바이트까지 같게 읽혔고, 현재 상태 61개도 같았다. 세 표는 VACUUM 뒤 21.1MB였다.

## owner 장부 행은 열로 둔다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 3번(같은 날). 로컬 DB 사본에서 `owner_rpc_operations`는 16,439행, 23.4MB였다.
- 원인: 행의 뜻이 JSON 안에 있었다.
  - `fingerprint`는 작업 종류와 owner가 인코딩한 호출(이름·인자·call id)을 담았다. reader는 `json_each`로 도구 이름과 call id를 꺼냈다.
  - `reply_json`은 호출이 어떻게 끝났는지를 담았다. `status`가 이미 그 경우를 나타냈고, 이 값을 읽는 코드는 없었다.
  - `run_key`는 run의 binding(`workflow_run_bindings`)을 한 번 더 적었다.
  - digest를 비교하던 Goal worker는 없어졌다. 인자와 결과는 세션의 `tool_call`·`tool_result` 노드에 있다.
- 결정:
  - 행은 `operation`, `tool_name`, `tool_call_id`, `outcome`(`returned`|`failed`|`cancelled`|`refused`) 열을 갖는다. `run_key`, `fingerprint`, `reply_json`은 지운다.
  - 도구 장부(`tool-ledger.ts`)는 이 열을 쓴다. 입장 검사, `uncertainRuns`, read recovery는 이 열을 읽는다.
  - `agent/owner-rpc-fingerprint.ts`는 쓰는 곳이 없어져 지운다.
  - 종류를 모르는 옛 행(`operation`이 NULL)은 전처럼 도구로 센다.
- 마이그레이션:
  - 열을 더하고 옛 reader와 같은 식으로 채운다. JSON이 아닌 fingerprint, 객체가 아닌 입력은 NULL을 남긴다. 옛 식은 이런 입력에서 오류를 낼 수 있었다.
  - read recovery 영수증은 두 작업을 fingerprint와 run key로 가리켰다. 이 값들은 한 번 쓰면 바뀌지 않는다. 그래서 지금 맞지 않는 영수증은 앞으로도 run을 풀지 못한다. 이런 영수증은 마이그레이션 때 revoke한다. 그러면 열이 없어진 뒤에도 입장 검사가 전과 같게 읽는다.
  - 다른 기기 DB도 같은 단계를 거친다. 그래서 테스트는 옛 형식 입력, 맞는 영수증, 어긋난 영수증을 담은 DB를 올려 본다.
  - `owner_read_recoveries`가 이 표를 참조하므로 다시 만들지 않고 `ALTER TABLE`로 바꾼다.
  - 사본 측정: 이 단계는 0.75초였다. 16,439행 모두 옛 reader 식과 값이 같았다. 표는 VACUUM 뒤 3.3MB였다.

## 엔진 실행의 주인은 앱 표에 둔다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 4번(같은 날). 앱 SQL이 엔진 JSON 안의 식별자를 `json_extract`로 찾았다. 실행은 `payload_json`의 `$.sessionId`·`$.identity.*`, 카드 큐 항목은 `element_json`의 `$.payload.*`였다. workflow마다 경로가 달라 `coalesce`로 두 경로를 봤고, 인덱스가 없었다. "Workflow 엔진 교체를 목표로 두고, admission과 조회를 먼저 엔진에서 뗀다 (2026-10-28)"에서 앱 소유 표로 옮기기로 한 부채다.
- 결정:
  - `workflow_execution_subjects(execution_id, session_id, run_id)`에 실행이 속한 session을 둔다. `run_id`는 Goal 실행이 모는 bound run일 때만 둔다. Goal의 다른 식별자(Goal instance, revision)는 run의 binding에서 읽는다.
  - 실행을 시작하는 곳이 엔진보다 먼저, 또는 같은 transaction에서 subject를 쓴다(`execution-subjects.ts`). Goal 실행과 사람 결정은 admission transaction 안에서, relayed approval·provider retry·카드 시도는 execute 앞에서 쓴다.
  - 카드 시도는 자기를 실어 나르는 큐 항목 id(`kanban_card_attempts.queue_item_id`)를 갖는다. `KanbanCardAttempt` workflow가 항목을 offer하기 전에 적는다. 항목 id는 `DurableQueue.process`가 같은 실행에서 만드는 값이다(`Activity.idempotencyKey`). 이 계산이 엔진과 어긋나면 dead letter 테스트(`orchestrator.test.ts`)가 깨진다.
  - 완료 근거, `uncertainRuns`의 진행 중 확인, 대화 삭제(`purgeGoalHistory`), dead letter 조회가 이 표를 읽는다. 결과 JSON(`result_json`) 검사는 엔진 결과를 확인하는 것이라 그대로 둔다.
  - relayed approval·provider retry·사람 결정 목록은 아직 `OwnerWorkflowStorage`의 payload를 TS에서 decode해 찾는다. 이 일은 2026-10-28 항목의 앱 소유 조회 표 단계에서 한다.
- 마이그레이션:
  - subject는 옛 조회와 같은 JSON 경로로 채운다. session이 없는 payload는 subject가 없다. 전에도 어떤 session 조회에도 걸리지 않았다.
  - Goal 실행의 run은 identity가 그 run의 binding과 같을 때만 적는다. 완료 근거가 맞춰 보던 조건이 이것이다.
  - 카드 시도의 항목 id는 같은 Goal·카드·시도 번호를 담은 card queue 항목에서 채운다. JSON이 아닌 항목은 건너뛴다.
  - 사본 측정: 이 단계는 10ms였다. 실행 300개의 session, binding과 맞는 Goal 실행 172쌍, 큐 항목 101개의 시도가 모두 옛 JSON 조회와 같았다.

## 시도의 미결 도구 호출은 행으로 둔다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 5번(같은 날). `agent_run_attempts.pending_tool_call_ids`는 id 목록 JSON 배열이었다. 도구가 시작하고 끝날 때마다 `json_insert`와 `json_each` 필터로 그 자리에서 고쳤고, 조회는 `<> '[]'`로 했다.
- 결정:
  - `attempt_pending_tool_calls(attempt_id, tool_call_id)`에 한 호출을 한 행으로 둔다. attempt가 지워지면 같이 지워진다.
  - 시작은 행을 넣고, 끝은 행을 지운다. 둘 다 attempt가 살아 있을 때만 하고, heartbeat 갱신과 한 transaction에서 한다.
  - 화면의 `pendingToolCallIds`는 rowid 순서, 곧 시작한 순서로 모은다. 같은 호출이 두 번 시작해도 한 번만 남는다. 전에도 끝나면 둘 다 지워졌다.
  - 없는 attempt의 미결 호출을 물으면 오류 대신 빈 목록이다. 부르는 곳은 모두 있는 attempt를 묻는다.
- 마이그레이션: 배열의 문자열 원소를 순서대로 옮기고 열을 지운다. 문자열이 아닌 원소는 도구 호출이 쓴 적이 없어 버린다. 전에는 읽을 때 decode 오류였다. 사본 측정: 시도 4,568개 중 5개가 미결 호출을 가졌고, 모두 같은 목록으로 옮겨졌다. 10ms였다.

## 세션 곁 상태는 제 표에 둔다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 6번(같은 날). `chat_metadata`는 namespace·key·JSON 값의 범용 표였다. 백그라운드 작업 결과, 세션의 workflow 실행 상태, 턴 요약도 여기 있었다. 실행 상태는 `json_extract(value, '$._tag')`로 찾았고, 턴 요약은 블록이 늘 때마다 배열 전체를 다시 썼다. 주인을 가리키는 FK가 없어서 대화를 지워도 행이 남았다. 사본에서 실행 상태 151개 중 31개, 요약 31개 중 2개가 지워진 대화의 것이었다.
- 결정:
  - `background_task_results(task_id, status, result)`: 작업 한 개당 한 행이다. 작업 행이 지워지면 같이 지워진다. 저장한 status는 attempt의 끝과 다를 수 있어 그대로 둔다. 사본에서 341개가 그랬다.
  - `workflow_executions(session_id, state, ...)`: 실행 상태의 case를 `state` 열에, 각 case의 필드를 열로 둔다. CHECK가 case마다 채울 열과 비울 열을 정한다. 진행 목록(완료 단계, 근거, 도구 결과)과 blocker 근거는 `workflow_execution_entries(session_id, list, position, value)`에 둔다. 저장은 실행 행을 upsert하고 목록을 지운 뒤 다시 넣는다. 읽기는 행을 case로 decode하므로, 형식이 틀린 행은 전처럼 읽기 오류다.
  - `turn_summary_blocks(session_id, position, turn_end, next_turn_node_id, text)`: 블록 한 개당 한 행이다. 새 블록은 맞는 요약 뒤에 붙고, 그 뒤에 있던 맞지 않는 블록은 지운다. 전의 배열 전체 쓰기와 결과가 같다. `ChatMetadata`에 `summaries`/`replaceSummaries`를 더했다. `SummaryBlock`은 `chat-store/metadata.ts`로 옮겼다.
  - 실행 상태와 요약은 세션이 지워지면 같이 지워진다. 대화 삭제도 이 표들을 직접 지운다.
  - 나머지 thread 상태(context usage, cold 관측 소비, 수동 compaction, model handoff)는 thread마다 작은 문서 하나라 `chat_metadata`에 둔다. 대신 대화 삭제가 그 대화 thread의 `chat_metadata` 행을 지운다. 전에는 지우지 않았다.
- 마이그레이션:
  - 주인이 없는 값은 옮기지 않는다. 지워진 작업·대화의 것이라 읽는 곳이 없다.
  - decode되지 않던 값도 옮기지 않는다. 전에는 읽을 때마다 오류였다. 이제는 결과가 없는 작업, idle 세션, 요약 없는 세션으로 읽힌다.
  - 요약은 전처럼 맞는 앞부분만 쓰인다. 블록 하나라도 decode되지 않으면 전처럼 요약이 없다. 끝이 정수가 아닌 블록부터는 옮기지 않는다. 그 블록부터는 맞는 요약으로 쓰인 적이 없다.
  - 실행 상태에서 다른 case의 필드는 전에도 읽지 않았으므로 버린다.
  - 옮긴 namespace를 지우고, 지워진 대화가 남긴 나머지 thread 상태도 지운다.
  - 사본 측정: 결과 3,247개, 실행 상태 120개, 요약 29개 세션(블록 154개)이 모두 같은 값으로 읽혔다. 37ms였다.

## 대기 메시지의 이미지는 행으로 둔다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 7번(같은 날). `queued_messages.attachment_ids`는 이미지 id의 JSON 배열이었다. 참조가 아니라서 쓰지 않는 이미지를 지울 때(`deleteOrphans`) 검사하지 않았다. 앱을 다시 열면 시작할 때 고아 첨부를 지우므로, 재시작 뒤 확인을 기다리는(held) 메시지의 이미지가 지워질 수 있었다. 전달할 때는 없어진 이미지를 조용히 뺐다.
- 결정:
  - `queued_message_attachments(message_id, position, attachment_id)`에 이미지 한 개를 한 행으로 둔다. `node_attachments`와 같은 모양이다. 메시지가 지워지면 같이 지워지고, `attachment_id`는 `attachments`를 참조한다.
  - 고아 첨부 삭제는 대기 메시지가 쓰는 이미지도 남긴다. 전달된 메시지의 행도 메시지가 남아 있는 동안 남는다. 그 이미지는 사용자 노드도 참조한다.
  - `queued_messages.in_transcript`는 읽는 곳이 없어 지운다.
- 마이그레이션: 배열에서 있는 첨부를 가리키는 문자열 원소만 원래 위치로 옮기고, 두 열을 지운다. 없는 첨부와 문자열이 아닌 원소는 전달할 때도 빠졌다. 사본 측정: 메시지 221개 중 이미지가 있는 것은 없었고, 8ms였다.

## 작업·하위 에이전트의 상태 열은 그대로 둔다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 8번(같은 날). `work_tasks.status`, `agent_invocations.status`, `subagents.status`·`last_task`·`last_answer`·`error`, `work_tasks.agent_name`이 서로의 사본처럼 보였다. 목록은 `subagents`의 마지막 실행 열을 최신 task를 조인하는 view로 바꾸자고 했다.
- 결정: 바꾸지 않는다. 사본에서 확인하니 어느 것도 다른 표에서 그대로 계산되지 않는다.
  - `subagents` 261개 중 19개(2026-09-15~20)는 work trace보다 먼저 생겨 task가 없다. view로 바꾸면 이들의 상태·요청·답이 사라진다.
  - `last_answer`는 하위 에이전트 답의 유일한 글 사본이다. 다른 곳에는 transcript 메시지 id만 남는다. 254개가 답을 가졌다.
  - `last_task`는 실행을 시작한 글이다. 이어 하기는 그 메시지, 재개는 원래 요청을 쓴다. task의 `request`와 242개 중 240개, 최신 invocation의 `message`와 240개만 같다.
  - `error`는 attempt 실패 이유에서 만든 코드다. `status`의 `interrupted`는 재시작이 따로 정한다.
  - `work_tasks.status`에는 attempt에 없는 `resumable`·`resuming`·`archived`가 있다. 최신 attempt와 1건이 달랐다(`blocked`와 `interrupted`). invocation 상태에는 `accepted`·`steered`가 있다. 각자 다른 생애를 기록한다.
  - `work_tasks.agent_name`은 하위 에이전트 task에서 이름(271개) 또는 `subagent`(165개)와 같다. 그러나 하위 에이전트가 지워지면 `agent_id`가 NULL이 되고, 이 이름만 남는다. 다른 task 4,131개는 `background_shell` 같은 종류 이름이라 참조할 행이 없다.

## run의 사용량은 chat_runs에 둔다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 9번(같은 날). `chat_runs.usage`는 run이 끝날 때 센 토큰 JSON이고, `api_usage_responses`는 provider 응답 한 번마다 한 행이다. 앞의 것을 뒤의 것 위의 view로 바꿀 수 있는지 봤다.
- 결정: 바꾸지 않는다.
  - 사본에서 사용량이 있는 run 1,753개 중 584개는 응답 장부가 생기기 전 run이라 장부 행이 없다. view로 바꾸면 이 사용량이 사라진다.
  - `reasoningTokens`는 장부에 열이 없다. 252개 run이 0보다 큰 값을 가졌다.
  - 장부 행을 run에서 만들어 채우면 "실제 응답 한 번에 한 행"이라는 장부의 뜻이 깨진다.
  - 둘 다 가진 1,169개 run은 입력 토큰(캐시 포함으로 맞춘 값)과 출력 토큰 합이 모두 같았다. 새 run은 두 곳에 같은 응답을 센다.

## BTW 대화는 메시지 행으로 둔다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 10번(같은 날). `btw_threads.messages`는 BTW 스레드 transcript 전체를 JSON 배열 하나로 두었다. 저장할 때마다 배열 전체를 다시 썼다. 메인 대화는 이미 `chat_thread_messages`에 메시지 한 개당 한 행으로 둔다("대화 transcript를 메시지 행에 저장한다 (2026-11-04)").
- 결정:
  - `btw_thread_messages(thread_id, seq, message)`에 메시지 한 개를 한 행으로 둔다. 스레드가 지워지면 같이 지워진다.
  - 저장은 저장된 메시지와 비교해 처음 달라진 메시지부터 지우고 다시 넣는다(`firstChange`). `updated_at` 갱신과 한 transaction이다. 지워진 스레드에는 쓰지 않는다. 전처럼 답이 늦게 끝나도 지운 스레드가 되살아나지 않는다.
  - 읽기는 행을 `seq` 순으로 이어 전과 같은 배열을 decode한다. 메시지 하나라도 형식이 틀리면 전처럼 읽기 오류다.
  - BTW는 secret sweep 대상이 아니었고, 그대로다.
- 마이그레이션: 배열의 원소를 JSON 글 그대로 순서대로 옮기고 열을 지운다. 배열이 아니던 값은 전에 읽을 때마다 오류였고, 이제 메시지가 없는 스레드로 읽힌다. 사본 측정: 스레드 2개의 메시지 31개가 같은 배열로 읽혔고, 5ms였다.

## 칸반 보드의 세션과 프로젝트는 Goal instance에서 찾는다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 11번(같은 날). `kanban_goals.session_id`·`project_id`, `kanban_goal_schedules.project_id`, `kanban_card_attempts.session_id`는 Goal instance(`workflow_goal_instances`)의 세션과 그 세션의 프로젝트를 베낀 값이었다. 세션의 프로젝트를 바꾸는 곳은 가져오기의 `foldWorktreeProjects`뿐이다. 이 함수는 가져온 세션만 있는 프로젝트를 접으므로, 보드가 있는 세션은 지금 옮기지 않는다. 그래도 사본이 세션과 같다는 것을 지키는 장치는 없었다. 사본에서는 모두 같았다.
- 결정:
  - 세 열을 지우고 읽을 때 `workflow_goal_instances`와 `sessions`에 조인한다. `kanban_goals`는 Goal instance를 참조하고, instance가 지워지면 같이 지워진다. 전에는 세션을 참조했다.
  - `project_root`는 남긴다. 보드를 시작할 때 `mode`, 대상 브랜치와 함께 정한 git 위치이고, worktree가 그 아래 있다. 프로젝트가 접힌 뒤에도 보드는 원래 저장소에서 일해야 한다.
  - `kanban_goals.goal_version`은 보드가 마지막으로 분류한 Goal 버전이라 남긴다. 현재 Goal 버전과 다르면 새 배정을 멈춘다. attempt의 `goal_version`·`plan_version`도 배정할 때 고정한 값이라 남긴다.
  - plan step과 `kanban_cards` 사이에 FK를 두지 않는다. plan step은 바뀌지 않는 revision JSON 안에 있고, 카드의 실패 횟수·재계획 횟수는 revision이 바뀌어도 이어진다.
- 마이그레이션: Goal instance가 있는 보드만 새 표로 옮긴다. instance가 없는 보드는 세션을 찾을 수 없다. 사본 측정: 보드 2개, 일정 2개, attempt 101개가 전과 같은 세션·프로젝트로 읽혔고, 13ms였다.

## 가져온 대화의 출처는 transcript 매핑에서 읽는다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 12번(같은 날). 가져온 대화의 출처가 두 곳에 있었다. `sessions.imported_from`과 `imported_sessions(source, external_id, session_id)`의 `source`다. 노드 쪽도 `nodes.detail.importedFrom`과 `imported_nodes(source, external_id, node_id)`가 겹쳐 보였다. 세션과 매핑은 `createImported`와 매핑 INSERT가 서로 다른 transaction이었다. 그 사이에 멈추면 매핑 없는 가져온 세션이 남고, 다음 pass가 같은 transcript로 세션을 또 만들었다.
- 결정:
  - `sessions.imported_from`을 지운다. `Session.importedFrom`은 `imported_sessions.source`를 읽는다. `imported_sessions.session_id`에 UNIQUE를 둔다. 가져오기는 transcript 하나에 세션 하나를 만든다.
  - `createImported`가 transcript(`source`, `externalId`)를 받아 세션과 매핑을 한 transaction에 쓴다.
  - `nodes.detail.importedFrom`은 둔다. 노드는 바뀌지 않는 증거이고, 이 값은 노드마다 다르다. 사본에서 가져온 세션의 노드 78개는 앱에서 이어 쓴 것이라 값이 없다. 도구 호출에 붙인 빈 assistant 대역 노드 1,563개는 transcript 줄이 없어 `imported_nodes` 행이 없다. `imported_nodes`는 같은 줄을 두 번 쓰지 않게 하는 키다.
- 마이그레이션: 세션마다 매핑을 하나만 남기고 UNIQUE를 만든 뒤 열을 지운다. 매핑이 둘인 세션은 생길 수 없지만, 깨진 파일 때문에 업그레이드가 멈추지 않게 첫 매핑만 남긴다. 매핑 없이 가져온 표시만 있던 세션은 앱 대화로 읽힌다. 그 transcript는 이미 다른 세션으로 다시 가져와졌다. 사본 측정: 세션 585개 중 가져온 446개의 출처가 같게 읽혔고, 5ms였다.

## 메모리 승격 결정은 후보 행 하나로 둔다 (2026-11-04)

- 계기: 정규화 안 된 표 목록 13번(같은 날). 승격 하나가 `knowledge_decisions`와 `memory_candidates`에 한 행씩 남았다. 두 행은 `decision_id UNIQUE`로 1:1이었다. 결정의 `text`·`status`는 후보의 `resolved_text`·`disposition`을 베꼈다. 같은 승격을 다시 요청했는지는 결정 쪽에서, 보여 줄 값은 후보 쪽에서 읽었다.
- 결정:
  - `knowledge_decisions`를 지우고, task·attempt·claim·대화·승인한 사용자 턴을 `memory_candidates`에 둔다. 같은 승격인지는 (claim, 승인 턴, `resolved_text`, `disposition`)의 UNIQUE로 본다. 전과 같은 키다.
  - 후보 id는 그대로다. 저장된 메모리 노드의 `detail.memoryCandidateId`, `memory_candidate_evidence`, `memory_usage_events`가 이 id를 가리킨다.
  - `MemoryCandidateView.decisionId`를 지운다. 화면과 다른 코드는 읽지 않았다.
- 마이그레이션: 결정과 후보를 짝지어 한 행으로 옮긴다. 승격은 두 행을 한 transaction에 썼으므로 짝이 없는 후보는 깨진 파일에서만 나온다. 그런 후보는 옮기지 않고, 그 근거와 사용 기록도 지운다. 사본에는 승격 행이 없었다.

## 새 DB는 빈 페이지를 조금씩 돌려준다 (2026-11-04)

- 계기: 정규화 마이그레이션(같은 날)을 앱 DB 사본에 돌렸다. 업그레이드 뒤 5,886 MB 중 2,410 MB(41%)가 빈 페이지였다. SQLite는 지운 공간을 파일에 빈 페이지로 남기고, 이후 쓰기가 그 페이지를 다시 쓴다. 파일을 줄이려면 `VACUUM`이 필요하다. 그러나 이 앱의 연결은 동기 `DatabaseSync`라 `VACUUM`이 이벤트 루프를 멈춘다. 사본에서는 55초 걸렸다. 그동안 쓰기 잠금을 쥐고 DB 크기의 약 두 배 디스크 여유를 쓴다. 연결을 따로 둬도 SQLite의 쓰기는 파일마다 하나라서 앱 쓰기가 같은 시간 동안 막힌다.
- 결정:
  - 전체 `VACUUM`은 앱이 돌리지 않는다. 기존 DB(`auto_vacuum` 0)의 빈 페이지는 이후 쓰기가 다시 쓴다.
  - 새 DB는 `PRAGMA auto_vacuum = INCREMENTAL`로 만든다. 이 설정은 첫 표 전, `journal_mode = WAL` 전에 걸어야 적용된다.
  - `FreePages.layer`가 10분마다 빈 페이지를 본다. 1,024개(4 MiB) 이상이면 `PRAGMA incremental_vacuum(256)`을 1,024개 아래로 내려갈 때까지 100ms씩 쉬어 가며 돌린다. 한 번은 1 MiB이고 1ms가 안 걸렸다. 앱의 연결 semaphore 줄에 서므로 앱 쓰기와 번갈아 돈다.
  - 별도 vacuum 연결은 두지 않는다. 잠금을 두고 앱 연결과 다투기만 한다.
- 남긴 것: 기존 DB를 incremental로 바꾸려면 전체 `VACUUM`이 한 번 필요하다. 필요해지면 사용자가 직접 실행하는 설정 동작으로 둔다.

## 실패 이름에 전송 오류 코드를 붙인다 (2026-11-04)

- 2026-11-04 제보: 두 run이 "The provider could not be reached."로 실패했다. 실패 span은 `HttpClientError:TransportError`와 `AiError:NetworkError`뿐이었다. 연결 거부·연결 시간 초과·끊김 중 무엇인지 알 수 없었다. 전송 코드는 백엔드 로그(`Compatible API request failed: …`)에만 있었고, 제보에는 로그가 들어가지 않는다.
- 이제 `errorCodesOf`(`runtime/failure-tag.ts`)가 실패의 `cause` 사슬에서 시스템 오류 코드를 모은다. 대문자·숫자·`_`로만 된 `code`만 받는다. 문장이나 주소는 받지 않는다.
  - 실패 span의 `failure`: `AiError:NetworkError (UND_ERR_CONNECT_TIMEOUT)`처럼 이름 뒤에 코드를 붙인다. 결함 알림과 리포트가 같은 값을 쓴다.
  - 모델 실패의 사용자 문장(`shownReason`): HTTP 상태처럼 괄호에 붙인다(`The provider could not be reached. (ECONNREFUSED)`). run 오류로 DB에 남으므로 재시작해서 실패 span이 사라져도 리포트에 남는다.
- compatible 클라이언트의 전송 코드 로그도 같은 함수를 쓴다.
- 같은 날 다른 기기에서 "Compatible API connection closed before the answer finished"가 다시 났다. 답 도중 끊긴 연결의 코드도 로그에만 있었다. 이제 요청마다 둔 Ref에 body가 끊긴 코드를 적고, `Disconnected` 실패가 그 코드를 담는다(`…finished: UND_ERR_SOCKET`). 제보는 그 기기의 로그를 볼 수 없으므로 run 오류에 남아야 한다.

## 리포트에 run별 span 합계를 담는다 (2026-11-04)

- 같은 제보에서 run-1은 사용자 메시지부터 첫 모델 요청까지 약 17초가 비었다. 실패 span만으로는 그 시간을 무엇이 썼는지 알 수 없었다. 2026-11-03 결정은 성공한 span을 끝나는 즉시 버렸다.
- 이제 recorder가 run이 `context_agent.run_id`로 이름을 단 trace의 span을 성공·실패 모두 경로별로 더한다. 남기는 것은 경로(span 이름), 횟수, 실패 수, 합계·최대 시간, 첫 시작 시각뿐이다. span 하나하나와 속성은 남기지 않는다. 문자열이 없으므로 로그 원문을 담지 않는 원칙은 그대로다.
- 상한: run당 경로 64개(넘는 새 경로는 개수만 센다), run 500개. 메모리에만 두므로 재시작하면 사라진다. worker 스레드의 성공 span은 합계에 없다.
- 리포트 번들은 version 3으로 올리고 run마다 합계 상위 20개(`spanTotals`)와 잘림 표시(`spanTotalsCut`)를 담는다. 미리보기에 "시간을 쓴 곳"으로 보이고, 진단 입력의 실패 run 텍스트 끝에 상위 10개를 붙인다.

## 리포트는 run을 연 사용자 메시지를 그 run에 넣는다 (2026-11-04)

- 같은 제보에서 run-1의 이벤트가 비어 있었고, 사용자 메시지 두 개는 "run 없는 항목"에 따로 있었다. 채팅은 사용자 메시지를 run을 시작하기 전에 저장하고 `run_id`를 달지 않는다. 그래서 묶음의 run마다 무엇을 물었는지가 빠졌고, 진단 입력의 `user asked:` 줄도 나오지 않았다. 로컬 DB에서 run을 달지 않은 사용자 메시지는 1,258개였다.
- 저장 방식은 그대로 둔다. 사용자 메시지 하나가 재시도·이어가기 run 여럿을 열 수 있다.
- 묶음에서 시각으로 짝짓는다. `run_id`가 없는 사용자 메시지는 직전 run 시작 뒤, 이 run 시작 전에 저장된 것이면 이 run의 것이다. run마다 최근 3개를 첫 이벤트로 두고, 이벤트 상한(60개)에서 다른 이벤트보다 먼저 빠지지 않는다. 뒤따른 run이 없는 메시지만 `unlinked`에 남는다.

## 마이그레이션이 쓴 WAL은 시작에서 비운다 (2026-11-05)

- 계기: 마이그레이션 15개(76~90)가 밀린 로컬 DB(5.6 GB)로 dev를 시작했다. `Database.make`가 73초 걸렸고, 마이그레이션 트랜잭션이 WAL에 790 MB를 남겼다. 이후 2분 넘게 화면 쿼리가 최대 20.8초씩 기다렸다.
- 원인: SQLite는 WAL이 1,000 페이지를 넘으면 커밋하는 연결에서 자동 checkpoint를 돈다. 그 커밋은 대개 가져오기 worker의 piece였다. native stack에서 worker 스레드가 `COMMIT` 안의 `sqlite3WalCheckpoint`에서 `fsync`·`pwrite`를 하고 있었다. piece는 쓰는 동안 앱 연결을 reserve하므로(`Turn`), 그 커밋이 끝날 때까지 앱의 모든 statement가 줄을 섰다. `Turn` 하나가 최대 20.3초였다.
- 결정: 마이그레이션을 하나라도 적용한 시작에서만 `migrateDatabase`가 커밋 뒤 `PRAGMA wal_checkpoint(TRUNCATE)`를 돈다. 시작은 이미 마이그레이션으로 막혀 있으므로, 같은 비용을 서빙 전에 치르고 WAL 파일을 0 바이트로 줄인다. 마이그레이션이 없는 시작은 건드리지 않는다.

## 서브에이전트 요청은 대화와 같은 compaction을 거친다 (2026-11-05)

- 계기: 서브에이전트 run 하나가 도구를 120번 부른 뒤 "Compatible context limit exceeded"로 끝났다(GLM-5.3-Flash, 창 100,000). 보내기 전 guard(`withinContext`)가 거절했다. 자식 요청은 별도 규칙(`compactChildToolResults`, 2026-09-24)으로 4,000자를 넘는 저장된 결과만 3,000자 미리보기로 줄였고, 창 예산은 보지 않았다. 대화 compaction을 자식에서 뺀 결정은 기록에 없다. 실패한 요청의 메시지 추정은 116,949 토큰이었다.
- 사용자 결정: 자식은 사실상 대화의 fork이므로, 같은 모델 창으로 대화와 같은 기준을 쓴다. 대화의 기준이 바뀌면 자식도 따라가야 한다.
- 그래서 자식의 별도 규칙을 없애고, 자식 요청도 대화의 `compactionHook`을 `budgetFor(그 모델의 창)`으로 거친다. 답한 run의 도구 출력 비우기, 미리보기, `leaveOutAt` leave-out이 같은 코드로 돈다.
- 다른 것은 compaction이 뺀 것 자리에 두는 pointer(`CompactionSources.pointers`)뿐이다. 자식의 도구 결과와 메시지는 기억 노드가 아니다. 뺀 결과는 `read_subagent_tool_result`로 다시 읽는 pointer가 되고, 아직 저장되지 않은 결과는 다시 읽을 곳이 없어서 빼지 않는다. 뺀 메시지 자리는 개수만 알린다.
- 자식에게는 모델 handoff가 없다. 요약 블록, `/compact` 기록, 캐시 식음 관측도 자식 thread에는 쌓이지 않으므로 그 단계는 할 일이 없다.
- 같은 요청에 적용하면 추정치가 27,513 토큰이다(stage `leave-out`).

## 턴 요약 블록을 동시에 요청한다 (2026-11-05)

- 계기: compaction을 빠르게 하려고 요약 요청을 쟀다. GLM-5.3-Flash(vLLM 앞 LiteLLM)에 요약 크기 요청(입력 17,682 토큰)을 보내면 59~84초가 걸렸고, 출력 16k~24k 토큰 중 14.5k~21.9k가 추론이었다. 기록된 요약 요청도 출력이 평균 5,476, 최대 15,614 토큰이었다. 밀린 블록은 하나씩 요약했으므로 `/compact`는 블록 수만큼 기다렸다.
- 결정: 블록은 자기 턴의 기억 노드만 읽고 서로를 읽지 않으므로, 밀린 블록을 최대 3개 동시에 요청한다(`summaryConcurrency`). 저장은 지금처럼 블록 순서대로, 앞 블록이 모두 저장된 뒤 한다. 앞 블록이 실패하면 이미 끝난 뒤 블록도 버리고 다음 번에 다시 요약한다.
- 출력 한도(`max_tokens`)는 요약에 두지 않는다. 추론 토큰도 한도에 들어가, 이 서버에서는 한도가 답 없는 요약을 만든다(2026-10-20 "호환 모델의 출력 한도 없음").
- 동시성 3은 같은 서버를 쓰는 채팅 요청을 고려한 값이다. 블록이 한꺼번에 저장되면 다음 요청의 prefix도 한 번만 바뀐다.

## run 안의 요청은 provider가 센 입력으로 창 상한을 지킨다 (2026-11-05)

> 일부 대체됨: 요청마다 다시 줄이던 방식은 "모델 요청은 앞 요청에 새 메시지만 붙여 보낸다"(2026-11-08)로 바꿨다. 이어 붙인 요청이 `leaveOutAt`을 넘을 때만 다시 계산하므로 자르는 자리가 step마다 움직이지 않는다. 보정치로 `leaveOutAt`을 낮추는 규칙은 그대로다.

- 계기: compaction은 메시지만 추정하고(ASCII 4자당 1토큰, 비ASCII 1자당 1토큰), 시스템 프롬프트와 도구 정의는 세지 않는다. 지난 하루 GLM-5.3-Flash 메인 요청은 provider 기준 최소 45,589, 평균 77,004 입력 토큰이었다. 메시지가 `leaveOutAt`(창의 55%) 아래여도 요청 전체는 창을 넘을 수 있었고, 서브에이전트 run은 보내기 전 guard에서 `ContextLimitExceeded`로 끝났다.
- 결정: `Budget`에 `inputCeiling`(창 − 답할 자리)을 둔다. 답할 자리는 pi의 기본값 16,384에서 창의 1/5을 넘지 않게 한다. `compactionHook`은 step 사용량이 오면 `provider 입력 − 그 요청 메시지 추정`을 기억하고, 다음 step부터 `inputCeiling − 그 값`이 `leaveOutAt`보다 작으면 그 자리를 leave-out 기준으로 쓴다.
- 보정치를 더하기로 한 이유: 대화는 저장된 기록을 바꾸지 않고 요청마다 다시 줄인다. 그래서 직전 실측은 줄여 보낸 요청의 크기이지 기록의 크기가 아니다. pi처럼 실측에 뒤 메시지 추정을 더하는 방식은 맞지 않고, 같은 요청의 실측과 추정의 차이를 다음 추정에 더한다.
- 범위: 평소 기준(55%와 그 절반까지 줄이기)은 바꾸지 않는다. 보정치는 창을 넘는 요청을 막는 데만 쓴다. 시작 기준과 줄이는 목표는 KV cache를 유지하는 compaction과 함께 다시 정한다. 지금 leave-out은 요청마다 다시 계산되어, 기준을 넘은 뒤에는 자르는 자리가 step마다 움직이고 prefix cache가 매번 깨진다.
- run의 첫 step과 입력 수를 알리지 않는 provider는 추정만 쓴다. 보정치는 run 안에서만 기억한다.

## 호환 모델의 단일 호출은 공개된 가장 낮은 추론 강도를 쓴다 (2026-11-05)

- 계기: 요약 요청이 GLM-5.3-Flash에서 59~84초 걸렸고, 대부분이 추론이었다(위 "턴 요약 블록을 동시에 요청한다"). 호환 `cheapestEffort`는 늘 `default`(전송 안 함)라서, 강도를 공개한 모델도 단일 호출에서 서버 기본 강도로 추론했다. 구독 모델은 같은 호출에 `low`를 보낸다.
- 결정: 호환 `cheapestEffort`도 구독과 같은 규칙을 쓴다. 대화가 `none`이고 모델이 `none`을 공개했으면 `none`, 아니면 `low`를 공개했을 때 `low`다. 공개된 레벨이 없거나 그 레벨이 없으면 지금처럼 `default`다. 요약·기억 해석·권한 분류가 이 값을 쓴다.
- 공개하지 않은 서버에는 보내지 않는다(2026-10-25 원칙 유지). 같은 날 GLM 서버(vLLM 앞 LiteLLM)에서 잰 값: 요약 크기 요청에서 `low`는 추론 0 토큰·3.9초였지만, `medium`은 10.5k, `none`은 3.5k, `high`는 105 토큰으로 강도와 맞지 않았다. `chat_template_kwargs.enable_thinking=false`는 GLM-5.3에서 무시되고(추론 12.8k) Qwen3.8-Flash-Next에서는 지켜졌다(추론 0). 강도 처리는 모델 template에 달려 있어 이름으로 추측하지 않는다.
- 사용자는 서버 운영자에게 강도 공개를 요청한다. LiteLLM `/v1/models`는 응답 형식이 고정되어 강도를 싣지 못한다. LiteLLM은 `model_info`의 `supports_reasoning`·`reasoning_effort_levels`를 루트의 `/model_group/info`(`supported_reasoning_efforts`)로만 알린다.

## 비운 도구 출력의 pointer는 다시 읽는 도구와 id만 말한다 (2026-11-05)

- 계기: 서브에이전트 run 하나가 139 step 뒤 `ContextLimitExceeded`로 끝났다(창 60,000). 오래된 출력을 모두 pointer로 바꿔도 run이 약 42.6k 토큰이었고, 그중 pointer 190개가 약 9.1k(개당 48토큰)였다.
- 결정: pointer는 `[Tool output cleared. Reread: <도구> <id>]`로 줄인다. 대화는 `read_evidence <node id>`, 자식은 `read_subagent_tool_result toolCallId <call id>`다. 개당 약 21~25토큰이다. 기억 노드가 없는 대화 출력은 `find_memory`와 `read_evidence`로 찾으라고 한다.
- 문구가 바뀌므로 진행 중인 대화의 요청 prefix는 한 번 바뀐다. pointer는 요청에서만 쓰고 저장하지 않는다.

## 컨텍스트 한도로 끝난 실행은 그 이유를 code로 남긴다 (2026-11-05)

- 계기: 서브에이전트 run이 `ContextLimitExceeded`로 끝났는데 `get_subagent_reports`는 `ModelRunError`만 보였다. 호환 모델의 실패는 `RUN_ERROR`에 code 없이 문구만 실렸고, 자식 보고서는 `repeated_tool_call` 외의 code를 모두 `ModelRunError`로 봤다.
- 결정: 호환 모델이 창에 맞지 않아 보내지 않은 요청은 `RUN_ERROR` code `context_limit_exceeded`로 끝난다. 화면은 이 code의 문구(`/compact`나 창 크기 확인 안내)를 보이고, 자식 보고서와 attempt 실패 이유는 `ContextLimitExceeded`가 된다. 부모 지침은 이 보고서를 받으면 남은 일을 작게 나눠 맡기라고 한다.
- provider가 400으로 거절한 창 초과(`exceed_context_size_error` 등)는 지금처럼 provider 실패로 둔다. 문구가 서버마다 달라 code로 가르지 않는다.

## native owner의 reply 기한은 dispatch부터 잰다 (2026-11-05)

- 계기: dev 백엔드에서 백그라운드 인덱싱의 native `add`가 2초 예산을 넘긴 memory-search 뒤에서 2.1초 기다리다 `request-timeout`으로 끝났다. 기한(2초)을 등록 시점부터 쟀기 때문이다. 이 실패가 publication gate 안에서 났으므로 gate가 멈춤(`stopped`) 상태가 되었다. 색인이 DB와 어긋났을 수 있다고 보고 검색과 갱신을 받지 않는 상태다. 이후 프로세스를 다시 시작할 때까지 모든 기억 검색 read와 인덱싱이 `PublicationFailed`로 실패했다. 2026-10-30 "read 예산의 시작 시점과 크기는 그대로 둔다"가 다시 보기로 한, 대기가 실패 원인으로 관찰된 경우다.
- 결정: reply 기한은 작업이 슬롯을 받아 worker에 보낸 때부터 잰다. 앞 작업 뒤에서 기다린 시간은 넣지 않는다. 앞 작업도 각자 기한이 있기 때문이다. 슬롯을 쥔 작업이 기한을 넘기면 owner의 `overdue` 신호가 완료된다. 그러면 그 작업의 호출자와 대기 중인 호출자 모두 `request-timeout`으로 끝난다. worker가 멈췄을 때 대기열이 무한히 기다리지 않게 하려는 것이다. 그 작업의 reply가 오면 신호를 새로 만든다.
- 바꾸지 않은 것: 기한 크기(memory-search는 `remainingMs`+2초, 나머지는 2초), native 예산의 시작 시점(SearchControl 등록), active 작업이 reply까지 슬롯을 쥐는 규칙, `request-timeout`이 fatal이 아니라는 점.
- 남은 일: 실패한 mutation이 native 상태를 바꾸지 않았어도(dispatch 전 실패, prepare의 SQL 실패) gate를 멈추는 범위, 멈춘 gate를 런타임에 복구하는 경로, 인덱싱 실패가 debug 로그로만 남는 경로(import backfill, secret sweep).

## 긴 run의 앞 step은 run 안에서 요약한다 (2026-11-05)

- 계기: 서브에이전트 run이 139 step 뒤 `ContextLimitExceeded`로 끝났다. 진행 중인 run은 leave-out하지 않으므로, 출력을 모두 pointer로 바꿔도 호출(약 27.7k)과 pointer(약 9.1k)가 남아 창 60,000에 들어가지 않았다. pointer를 줄여도 step 수에 비례하는 부분은 그대로다.
- 결정: `compactionHook`이 run의 앞 step을 20개씩 블록으로 요약하고, 그 step들(호출과 결과) 자리에 요약 하나를 보낸다. 최근 10 step은 원문이다. 요약하지 않은 step이 `leaveOutAt`의 절반(leave-out이 줄이는 크기)을 넘고 블록 뒤에 10 step이 남을 때 요약할 차례다. 대화와 자식이 같은 기준을 쓴다.
- 요약은 run의 scope에서 백그라운드로 한 번에 하나씩 만든다. 차례를 찾은 요청은 기다리지 않는다. 요약기는 run 모델을 공개된 가장 낮은 강도로 부르고(`cheapSummary`), 각 출력 옆에 다시 읽을 위치를 적어 요약이 그것을 인용하게 한다. usage는 `step-summary`로 기록한다.
- 블록은 메모리에만 두고 run이 끝나면 버린다. 저장하지 않으므로 마이그레이션이 없다. 블록은 첫 step과 마지막 step의 첫 call id로 찾아서, run이 자라도 같은 자리에 들어간다. 다시 읽을 곳이 없는 출력이 있는 블록은 기록될 때까지 요약하지 않는다.
- 요약이 한 번 실패하면 그 run에서는 다시 요청하지 않는다. 실패한 요청을 매 step 되풀이하지 않기 위해서다. 그 run은 전처럼 pointer만 쓴다.
  - (2026-11-12 수정, 사용자 결정) 연속 3번(`stepSummaryFailureLimit`) 실패해야 그 run에서 멈춘다. 요약 하나가 만들어지면 횟수를 0으로 돌린다. dev 백엔드에서 요약 요청이 120초 제한에 걸리자(`TimeoutError`, 같은 시간대에 스킬 검토도 타임아웃) 서브에이전트 run이 끝까지 요약 없이 pointer만 쌓아 메시지 985개, 약 139k 토큰까지 자랐다. 타임아웃과 끊긴 연결은 지나가는 실패라 한 번으로 run 전체를 포기하지 않는다. 매 step 되풀이하지 않는다는 원래 목적은 한도로 지킨다.
- 남은 한계: 블록 요약도 run 안에 남으므로 아주 긴 run(블록 수십 개)은 요약만으로도 창을 채울 수 있다. 블록을 다시 합치는 단계는 아직 없다.

## 로컬 임베딩 모델을 EmbeddingGemma 2로 바꾼다 (2026-11-06)

- 계기: 기억 검색 재설계(Tantivy + Lindera, 로컬 reranker)에서 벡터 채널이 rerank 후보를 가장 많이 더하는 채널이었다(`docs/memory-search-measurements.md`의 "rerank"). 그래서 granite-97m-r2(384차원)보다 나은 임베더를 찾았다. 후보는 KURE-v3와 EmbeddingGemma 2였다. 사본 전체를 두 모델로 임베딩하는 벤치가 너무 오래 걸려 중단하고, 공개 자료로 골랐다.
  - KURE-v3: 1.1B, 2048차원, mean pooling. 공개된 ONNX가 없어 직접 export해야 한다.
  - EmbeddingGemma 2: Apache-2.0. text 모델 270M, 768차원(MRL 512·256·128), 8k context, 100개 넘는 언어. `onnx-community/embeddinggemma-2-ONNX`에 fp16·q8·q4 파일이 공개되어 있다.
- 결정: 앱 임베더를 EmbeddingGemma 2로 바꾼다. 둘 다 바꾸기 쉬워야 한다는 조건이 있었다. 그래서 모델을 `packages/memory-agent/src/memory/embedding/models.ts`의 모델 표로 옮겼다. 항목 하나가 다음을 정한다.
  - 차원, 출력 종류(`cls`, `sentence-embedding`), text 모델만 로드할지 여부
  - role별 prompt, 배치 한도, 모드별 파일과 identity tag
  - `localModel`을 다른 항목으로 바꾸면 앱 임베더가 바뀐다. KURE-v3로 바꾸려면 ONNX export와 출력 종류 `mean`이 더 필요하다.
- gpu 모드는 `model_fp16`을 WebGPU에서, cpu 모드는 `model_quantized`(q8)를 CPU에서 돌린다. fp32 대비 cosine은 fp16이 0.9998, q8이 0.9997이다. 768차원을 그대로 쓴다.
- ONNX export에는 vision과 audio encoder 설정도 들어 있다. config의 `vision_config`와 `audio_config`를 비워 text 모델만 로드한다. 출력 `sentence_embedding`은 모델이 pooling과 정규화까지 마친 벡터다.
- `embed(texts, role)`로 바꿨다. prompt는 모델의 sentence-transformers 설정을 따른다.
  - `query`(검색 질의, 규칙을 고르는 글): `task: search result | query: `
  - `document`(색인하는 노드, 규칙, 서로 견주는 정정): `title: none | text: `
  - granite는 prompt가 없어서 두 role이 같다.
- 측정: Apple Silicon, worker와 같은 방식으로 로드, 512토큰 텍스트, 웜 배치 1회.

  | 모델·파일·장치       |       배치 |                     token/s |        최대 footprint |
  | -------------------- | ---------: | --------------------------: | --------------------: |
  | granite quint8, CPU  |         16 |                       4,919 |               1.96 GB |
  | granite fp32, WebGPU |         16 |                       8,039 |               3.29 GB |
  | gemma-2 fp16, WebGPU | 4 / 8 / 16 | 4,852 / 5,034 / 3,756~4,146 | 1.47 / 1.92 / 2.65 GB |
  | gemma-2 q8, CPU      | 4 / 8 / 16 |         864 / 825 / 710~771 | 1.83 / 2.62 / 3.04 GB |
  - 두 장치 모두 512토큰 4개 배치가 가장 빠르거나 그에 가깝고, 메모리도 가장 적었다. 그래서 gemma-2의 배치 비용 상한을 `4 × 512²`로 둔다. 512토큰 4개, 또는 256토큰 16개다.
  - 질의 하나(웜)는 fp16 WebGPU 43 ms, q8 CPU 128 ms다.
  - cpu 모드 임베딩은 granite보다 약 5.7배 느리다(864 대 4,919 token/s).

- 네이티브 벡터 검색 admission(2026-10-20)은 측정한 384차원만 받았다. 768차원도 같은 방식으로 쟀다(4bit, k=48, 웜 30회 median).

  | 인덱스 크기 | 384차원 allowlist 없음 / 전체 | 768차원 allowlist 없음 / 전체 |
  | ----------: | ----------------------------: | ----------------------------: |
  |         64k |                0.66 / 7.69 ms |                0.57 / 7.79 ms |
  |        200k |               0.78 / 25.60 ms |               1.46 / 25.01 ms |
  |        800k |              2.43 / 101.86 ms |              5.34 / 104.31 ms |
  - 비용은 allowlist 처리가 거의 전부다. 그래서 admission을 차원 ≤768로 넓힌다. 4bit, k ≤48, 남은 시간 조건은 그대로다.

- 결과: identity가 `onnx-community/embeddinggemma-2-ONNX@fp16/sentence-embedding/2048/chunks-v1-512-128`(cpu 모드는 `@q8/`)로 바뀐다. 그래서 indexer가 모든 노드를 다시 임베딩한다. 벤치 사본 기준으로 청크는 63,671개, UTF-16 2,840만 자다. 다시 임베딩하는 동안 아직 임베딩하지 않은 노드는 글자 검색과 형태소 검색으로만 찾는다.
  - 모드를 바꾸면 전부 다시 임베딩하는 것은 전과 같다. 두 모드의 identity가 다르기 때문이다.
- 남은 일:
  - 16 GiB 임계값은 granite에서 WebGPU가 메모리를 더 썼기 때문에 둔 값이다. gemma-2는 반대로 WebGPU가 적게 쓰고 다섯 배 넘게 빠르다. `auto` 정책을 다시 볼지 결정해야 한다.
  - 사본을 다시 임베딩한 뒤 평가 세트로 검색 품질과 재임베딩 시간을 잰다.

## 정정을 묶는 임계값은 임베딩 모델 항목에 둔다 (2026-11-06)

- 계기: 정정 묶기(`improve/items.ts`)의 cosine 임계값 0.85는 granite에서 정한 값이다. 실제 사용에서 0.75는 정정 125개 중 103개를 한 묶음에 넣었고, 0.85는 묶음마다 주제가 하나였다. 모델을 바꾸면 cosine 분포가 바뀌어 이 값이 맞지 않는다.
- 측정: 벤치 사본의 실제 정정 316개(프로젝트 12개)를 granite 0.85로 묶은 결과를 기준으로 삼았다. gemma-2로 임계값마다 묶은 결과가 그 기준과 얼마나 같은지 adjusted Rand index(ARI)로 쟀다. 기억 원문은 출력하지 않았다.
  - `document` prompt: 0.825~0.86에서 ARI 0.77~0.79로 고르다.
  - 문장 유사도 prompt(`task: sentence similarity`): 0.87~0.90에서 최고 0.78이다. 그 아래로는 급히 떨어진다.
  - 군집 prompt(`task: clustering`): 0.955에서 최고 0.73이다. cosine이 거의 모두 0.7 위에 모인다.
  - 비교 기준: granite 자신의 0.87과 0.85 사이 ARI가 0.82다.
- 결정:
  - 정정은 `document` role로 임베딩한다. 그래서 role에서 `clustering`을 뺐다.
  - 임계값은 모델 표 항목의 `sameMeaning`에 둔다. 모델과 함께 바뀌어야 하기 때문이다. granite는 0.85, gemma-2는 고른 구간의 가운데인 0.84다.

## WebGPU 확인은 확인한 모델 파일과 함께 저장한다 (2026-11-06)

- 계기: 설정의 `gpuCheck`는 granite fp32 파일이 WebGPU에서 돌았는지만 기록했다. 모델을 EmbeddingGemma 2(fp16)로 바꾸자 이전 결과를 그대로 썼다. 그 결과로 `auto`가 GPU를 고를 수 있었다. fp16은 GPU의 shader-f16 지원에 기대므로 fp32가 된 기기에서도 안 될 수 있다. 그러면 같은 fp16 파일이 CPU에서 느리게 돈다(512토큰 4개 배치 494 token/s, q8은 864).
- 결정: `GpuCheck`에 확인한 gpu 모드 파일(`<model id>/onnx/<file>.onnx`)을 `model`로 둔다. 다른 파일의 결과나 `model`이 없는 이전 결과는 확인하지 않은 것으로 본다. `auto`는 GPU를 고르지 않고, 시작할 때 다시 확인한다. 설정 화면도 "아직 확인하지 않았어요"로 보인다.
- 설정 화면 문구도 고쳤다. GPU 모드는 granite에서 메모리를 1~1.6GB 더 썼다. gemma-2에서는 CPU 모드보다 다섯 배쯤 빠르고 메모리도 조금 덜 쓴다. 확인할 때 내려받는 파일은 약 570MB다.

## 임베딩 자동 모드는 GPU 모드로 돈다 (2026-11-06)

- 계기: `auto`는 메모리가 16 GiB 이상이고 저장된 WebGPU 확인이 성공했을 때만 GPU 모드였다. 이 기준은 granite에서 WebGPU가 메모리를 더 썼기 때문에 둔 것이다(fp32 2.9 GB, quint8 CPU 1.3 GB). EmbeddingGemma 2에서는 반대다. WebGPU fp16이 CPU q8보다 메모리를 덜 쓰고(1.47 GB 대 1.83 GB) 다섯 배 넘게 빠르다.
  - 확인 결과에 모드를 맡기면 업그레이드 뒤 첫 시작에 문제가 생겼다. 확인 결과가 없어서 CPU 모드(q8)로 전체를 임베딩한다. 다음 시작에 GPU 모드(fp16)로 바뀌면 identity가 달라 한 번 더 임베딩한다.
- 사용자 결정: 메모리 기준을 없앤다. `auto`는 GPU를 먼저 쓰고, 안 되면 CPU를 쓴다.
- 구현: `auto`는 gpu 모드다. gpu 모드는 원래 WebGPU에서 로드에 실패하면 같은 파일을 CPU에서 돌린다. 그래서 확인을 먼저 할 필요가 없고, 기기에 따라 identity가 바뀌지 않는다.
  - CPU로 넘어가면 fp16 파일을 CPU에서 돌린다. q8보다 느리다(512토큰 4개 배치 494 대 864 token/s).
  - cpu와 gpu 파일이 identity를 함께 쓰게 해서 q8로 넘어가는 방법도 있었다. 사용자가 그렇게 바꿀 필요는 없다고 했다.
- 시작할 때와 모드를 고를 때 돌던 WebGPU 확인은 뺐다. 모드가 그 결과에 기대지 않고, 시작할 때 돌리면 임베더 worker 옆에서 같은 파일을 한 번 더 내려받고 불러오기 때문이다. 확인은 설정 화면의 "다시 확인" 버튼으로만 돈다. 실제로 어디서 도는지는 실행 배지가 보인다.
- `EmbeddingOverview`에서 `memoryBytes`와 `gpuMemoryThreshold`를 뺐다.

## lexical 색인은 native owner 안의 Tantivy로 두고 노드 변경을 기록해 맞춘다 (2026-11-06)

- 계기: 검색 재설계 벤치(docs/memory-search-measurements.md "검색 재설계")에서 Tantivy 색인 하나에 전부 점수 매기기가 FTS5보다 빠르고 품질이 같거나 나았다. 형태소는 Lindera ko-dic을 Kiwi 규칙으로 골라도 Kiwi와 같거나 조금 나았다. 사용자는 Tantivy를 거의 확정했고, 검색 엔진 전환을 이어서 하자고 했다.
- 결정: Tantivy 색인을 vector 색인과 같은 native search worker(`turbovec` 애드온의 `LexicalIndex`)에 둔다.
  - 필드는 `ngram`(위치 있는 3글자, FTS5 trigram과 같음)과 `lindera`(Lindera 형태소를 Kiwi 규칙으로 고른 검색어)다. `seq`와 `project`는 fast field다.
  - 색인 폴더는 `<storage>/lexical/<layout hash>`다. 스키마나 분석 규칙이 바뀌면 layout 문자열을 바꾼다. 그러면 새 폴더를 처음부터 만든다.
  - Lindera ko-dic 사전은 빌드할 때 내려받아 애드온에 넣는다. 애드온이 1.5MB에서 95MB가 된다.
- SQLite가 원본이다. Tantivy는 vector 색인처럼 파생 색인이다.
  - 노드의 삽입, 원문·프로젝트 변경, 삭제, 숨김 추가·해제는 SQLite trigger가 같은 transaction에서 `lexical_changes`에 기록한다. secret sweep, 프로젝트 합치기, 삭제가 따로 알릴 필요가 없다.
  - indexer가 기록을 id 순서로 읽어 batch로 반영하고, 반영한 id까지 지운다. 그 사이에 생긴 변경은 더 큰 id라 다음 batch에 남는다. 한 batch는 기록 512개, 원문 약 1MiB까지다. 비었거나 숨긴 노드, 지운 노드는 색인에서 뺀다.
  - `lexical_index`에 색인 build 이름을 둔다. worker 색인의 이름(Tantivy commit payload)과 다르거나 없으면 색인을 비우고, 모든 노드를 최신순으로 다시 기록한다. 색인을 먼저 비우므로 중간에 멈추면 다음 시작에 다시 만든다.
  - publication gate(`withMutation`)는 쓰지 않는다. 읽기가 아직 반영하지 않은 변경이 있는 노드의 히트를 버리면 SQLite 스냅샷과 맞기 때문이다(검색 전환 단계).
- 반영은 실행이 끝난 뒤 vector 색인보다 먼저 돈다. 모델이 필요 없으니 그 실행의 말을 가장 빨리 찾게 하려는 것이다. 시작할 때, 가져오기 뒤, secret sweep 뒤에도 돈다. FTS5는 삽입 trigger로 바로 찾혔지만, 이제 실행 중에 쓴 노드는 실행이 끝나야 글자 검색에 잡힌다.
- 읽기 전환: native read의 text·morph 채널은 FTS5(`nodes_fts`·`nodes_morph`) 대신 lexical 색인에서 찾는다.
  - text는 3글자 이상 검색어의 gram 구절(BM25)과 두 글자 검색어마다 최신 일치를, morph는 질문 원문을 색인의 형태소 규칙으로 나눈 검색어(BM25)를 쓴다. 호스트는 morph 검색어를 만들지 않고 질문(`morphQuery`)을 보낸다.
  - 채널마다 k의 2배를 찾아 같은 SQLite 스냅샷에서 허용 프로젝트이고 `lexical_changes`에 남은 변경이 없는 노드만 k개 남긴다. 비었거나 숨긴 노드는 indexer가 넣지 않고 숨김 추가·해제도 기록되므로, 읽기는 원문이나 숨김을 다시 보지 않는다. 색인과 스냅샷이 어긋난 노드는 반영될 때까지 빠진다.
  - 읽기는 반영 안 된 변경 수(`lexicalPending`)를 돌려주고, `FindResult.textUnindexed`로 모델에 알린다. Kiwi 적재를 기다리던 `"morph"` degraded는 없앴다.
  - Kiwi 분석기와 `nodes_fts`·`nodes_morph`·`node_morphs` 테이블은 아래 결정으로 지웠다.
- coverage count(미임베딩 발언, lexical 미반영 변경, 미해석 노드)는 native read에서 뺐다. seed 순위 읽기의 일이 아니고, Rust에 `quality.ts` 규칙을 SQL로 베껴 두게 만들었다. native worker가 자기 read-only `node:sqlite` 연결로 `quality.ts` 필터를 써서 읽기 뒤에 센다(`coverage.ts`). 메인 스레드에서 검색마다 세면 약 30ms씩 막히므로 worker에 둔다. 모델에게 주는 힌트라 읽기 스냅샷과 같지 않아도 된다.
- 벡터 후보 SQL은 kind·공백·숨김 조건(`EMBEDDED_KINDS`·`MEANINGFUL`) 대신 색인을 떠나기를 기다리는 벡터(`memory_graph_vector_removals`)만 뺀다. indexer는 검색할 수 있는 발언만 임베딩하고, 숨긴 topic과 바뀐 노드의 벡터는 그 대기열로 가므로 결과가 같다(bench 사본의 세 프로젝트에서 행 수 일치). 대신 `nodes_embeddable` 부분 색인을 못 써서 `nodes_project`로 프로젝트의 모든 노드를 훑는다. 후보 SQL은 178k 노드 프로젝트에서 40→73ms, 27k 노드 프로젝트에서 4.8→8.5ms로 늘었다(native-read-bench 후보+벡터 p50: find 28→51ms, interpret·recall 3.9→7.5ms). 사용자가 목적에 맞지 않는 SQL을 지우기로 했다.

## Kiwi 형태소 분석과 SQLite FTS5 색인을 지운다 (2026-11-06)

- 계기: 글자·형태소 검색이 lexical 색인으로 옮겨 가서 Kiwi 분석기와 FTS5 테이블을 읽는 곳이 없다. 사용자가 Kiwi를 지우는 방향으로 정했다.
- 지운 것:
  - `MorphAnalyzer`, `kiwi-worker`, `kiwi-nlp` 의존성, 실행 파일의 Kiwi worker와 WASM, `memoryAgentLayer`의 `morphAnalyzer` 옵션.
  - indexer의 형태소 분석 단계(`analyzeAll`·`analyzeUpTo`). 실행 끝, 시작, 가져오기, secret sweep 뒤에는 lexical 반영과 임베딩만 돈다.
  - schema 단계 하나가 `nodes_fts_insert` trigger와 `nodes_fts`·`nodes_morph`·`node_morphs` 테이블을 지운다. secret sweep과 대화 삭제는 이 테이블을 고치지 않는다. 노드 변경은 `lexical_changes`가 기록한다.
  - eval의 `search-set terms`·`fts` 명령과 `recall --terms`. eval 구성은 Kiwi layer 대신 `searchTuning`의 `morph`로 형태소 채널을 끄고 켠다.
- 남긴 것:
  - 내려받아 둔 Kiwi 모델 폴더(`<storage>/models/kiwi-0.24.0`)는 지우지 않는다. 사용자가 지울 수 있다.
  - 지운 테이블이 쓰던 공간은 VACUUM 전까지 파일에 빈 page로 남는다. VACUUM은 큰 DB에서 오래 걸려 자동으로 돌리지 않는다.
  - lexical 색인의 layout 이름(`…lindera-ko-dic-kiwi-rules/v1`)은 바꾸지 않는다. 형태소 규칙이 Kiwi에서 왔다는 뜻이고, 바꾸면 색인을 처음부터 다시 만든다.

## 검색은 한 시점까지의 기억만 읽을 수 있다 (2026-11-06)

- 계기: 평가 세트의 기록된 질문은 그 질문 전에 저장된 노드만 정답이 될 수 있다. pool은 지금 DB를 검색한 뒤 나중 노드를 지웠다. 그래서 app run은 기록된 item 845개 중 652개에서 30개를 못 채웠고(평균 15.3개), 처음부터 seq로 거른 Tantivy·벡터 bench run(평균 약 30개)과 공정하게 비교되지 않았다. interpreter도 같은 문제가 있었다. 지난 발언의 후보를 찾을 때 나중 노드가 검색 자리를 차지한 뒤 걸러졌다.
- 결정: `FindInput.beforeSeq`를 둔다. 있으면 그 seq 전에 저장된 노드만 찾고 그래프로도 그런 노드에만 닿는다.
  - native read는 `beforeSeq`로 벡터 후보 SQL에 `n.seq < ?`를 더하고, lexical 수집기는 seq fast field로 거른다. BM25 통계는 색인 전체 기준이다.
  - 찾은 노드의 정정·철회 표시(`supersededBy`, `latest`)는 지금 기준으로 둔다. 쓰는 곳(interpreter, 평가)은 id만 본다.
  - interpreter는 발언의 seq를 넘긴다. 평가 pool은 사후 필터를 지우고 `beforeSeq`로 검색한다. 지금까지의 app·vector·text·morph run은 다시 만들어야 한다.

## 검색 결과를 로컬 reranker로 다시 줄 세운다 (2026-11-06)

- 계기: 평가 세트에서 cross-encoder rerank가 앱 검색의 nDCG@10을 0.400에서 0.581로 올렸다(KURE-Reranker-nano fp16, 쌍당 192 token, WebGPU p50 965 ms·p95 1,152 ms, docs/memory-search-measurements.md "rerank"). find 질문과 recall(사용자 문장 세 개를 이은 질문) 모두 올랐다.
- 모델: `nlpai-lab/KURE-Reranker-nano`(Apache-2.0)다. 원본은 safetensors만 공개한다. optimum으로 ONNX를 export하고 fp16으로 바꾼 파일을 사용자 계정의 공개 repo `CreeJee/KURE-Reranker-nano-ONNX`에 올렸고, 앱은 거기서 내려받는다.
  - 런타임은 임베더와 같은 transformers.js·onnxruntime-node WebGPU다. Windows는 D3D12, Linux는 Vulkan, Mac은 Metal로 GPU 회사와 상관없이 돈다. safetensors를 바로 읽는 candle은 GPU backend가 CUDA·Metal뿐이라 Windows의 AMD·Intel GPU에서 CPU로만 돈다. 사용자는 Windows에서 안 되는 것을 받아들이지 않았다.
  - `KURE-Reranker-base`는 Qwen3 1.7B급(3.4 GB)에 ONNX도 없어 검색 예산에 들지 않는다. `KURE-v3`는 임베딩 모델이다.
- 동작:
  - 로컬 임베더가 gpu 모드일 때만 켠다. CPU에서는 batch가 2.5–6 s라 예산을 넘는다. 사용자가 임베더에 CPU를 고르면 reranker도 GPU를 쓰지 않는다.
  - 모델은 시작할 때 백그라운드로 내려받고 적재한다. 검색은 기다리지 않고, 준비 전에는 fused 순서를 쓴다. WebGPU 적재에 실패하거나 worker를 잃으면 다시 시작할 때까지 끈다.
  - 후보는 vector·morph·text 채널의 상위 10개를 번갈아 합친 것이다(측정한 설정). reranker 순서대로 그 후보들의 fused 점수를 다시 나눠 주므로 그래프 탐색의 utility 하한은 그대로다.
  - find_memory, compaction의 기억 보충(`retrievalAppendix`, 최근 사용자 문장으로 찾는다), 외부 agent의 기억 단서(`externalMemoryLeads`)가 켠다. 해석 후보 검색은 끈다. 백그라운드에서 대량으로 돌아 사용자 검색이 기다리는 worker를 차지하고, 발언끼리 견주는 질의는 측정하지 않았다.
  - 검색은 점수를 2초(native read 예산)까지 기다린다. 넘기면 fused 순서로 간다. ONNX batch는 중단할 수 없어 worker에서 끝까지 돈다.

## onnxruntime-node를 1.31.1로 올린다 (2026-11-08)

- 계기: 임베더와 reranker가 같은 때 WebGPU에서 돌자 백엔드 프로세스가 죽었다.
- 원인: onnxruntime의 WebGPU EP는 한 프로세스의 세션이 모두 GPU device 하나를 같이 쓴다. 1.30.0은 두 스레드가 동시에 `Run()`하면 이 device의 command buffer를 같이 건드린다. 그러면 Metal assertion(`commit command buffer with uncommitted encoder`)이나 Dawn 안의 SIGSEGV로 죽는다(microsoft/onnxruntime#31627 macOS, #32561 Linux). #32587에서 고쳐 1.31.1에 들어갔다.
- 확인: 임베더와 reranker를 worker thread 두 개에서 쉬지 않고 같이 돌렸다. 1.30.0은 몇 초 안에 위 assertion으로 죽었고, 1.31.1은 90초 동안 둘 다 돌고(rerank 63번, 임베딩 51번) 정상 종료했다.
- 방식: transformers.js를 최신인 4.3.2로 올리고, transformers가 쓰는 onnxruntime-node만 pnpm override로 1.31.1에 맞춘다. 4.3.2와 4.4.0-next.0도 1.30.0을 고정해 버전만 올려서는 안 된다. 1.31.1로 올리는 huggingface/transformers.js#1879가 release되면 override를 지운다.
- 버린 대안:
  - 프로세스 전체의 GPU lock: release가 나오면 버릴 코드다.
  - transformers.js의 `globalThis[Symbol.for("onnxruntime")]`로 1.31.1을 넣는 방법: transformers가 모듈을 불러올 때 1.30.0을 그대로 `require`해서 한 프로세스에 onnxruntime이 두 벌 올라온다. transformers가 만든 `Tensor`와 runtime의 `Tensor`가 다른 class가 되는 문제(huggingface/transformers.js#1840)도 있다.
- 남은 일: 같이 돌면 GPU를 나눠 쓰므로 각자 느려진다. 1.31.1에서 백필 중 rerank 지연을 다시 재고, 2초 예산을 넘기는 일이 잦으면 우선순위나 쌍 수를 정한다.

## 기억 계열 CLI를 저장소 직접 읽기로 제공한다 (2026-11-08)

- 사용자 결정: context-agent 고유 기능 중 기억 계열(find_memory·read_evidence·trace_evidence 대응)을 `effect/cli` 기반 별도 CLI 명령으로 외부에 제공한다. v1 명령은 `find-memory`·`read-evidence`·`trace-evidence` 세 개다. workflow·칸반·가져오기 등 다른 고유 기능은 v1에서 제외하고 후속 검토로 남긴다.
- 접근 경로는 실행 중인 앱의 HTTP API가 아니라 저장소 직접 읽기다. CLI는 앱 실행 여부와 무관하게 동작하고, 저장소를 읽기 전용으로만 접근한다: 마이그레이션·쓰기·잠금 선점을 하지 않는다. 앱 실행 중 동시 읽기 가능 여부는 spike로 확인하고, 불가하면 직렬화 방법을 기록한다.
- 배포는 별도 진입(`packages/memory-agent/bin/context-agent-cli.ts`, package.json `bin`에 등록)으로 하고 실행 파일 의존성에 포함한다. 기존 `context-agent` 실행 파일에 하위 명령으로 추가하지 않는다.
- 2026-10-18의 CLI 인자 결정(`CliConfig.builtIns: []`, 기존 옵션 이름·사용법 문구 유지)은 기존 `context-agent` 명령의 옵션 보존 목적이다. 이번 신규 CLI는 그 결정에 묶이지 않고 자체 플래그·도움말을 새로 정의한다.
- CLI는 기억 읽기에 필요한 레이어만 조립한다. `memoryAgentLayer` 전체는 열면서 마이그레이션을 수행하므로 그대로 쓰지 않는다. 읽기에는 native-search worker thread 하나가 필요하고(벡터·글자·형태소 채널 전담), 임베딩 모델이 없으면 vector 채널을 생략한 degraded 결과를 그대로 쓴다(`FindResult.degraded`). 가져오기·redaction·샌드박스 등 다른 worker는 띄우지 않는다.
- 저장소 위치는 `--storage` 플래그와 `CONTEXT_AGENT_HOME` 환경 변수(기존 관례)로 지정하고 기본값은 `defaultStorageRoot`다.
- spike 결과(2026-11-08, 같은 날 측정):
  - SQLite: WAL 저장소를 두 번째 프로세스가 읽기 전용으로 여는 것은 된다. 쓰는 쪽이 트랜잭션을 연 동안에도 읽기가 성공했고 `busy_timeout`도 필요 없었다.
  - 벡터 캐시 lease: turbovec `CacheLease`는 `writer.lock`을 `try_lock`으로 잡는 배타 락이다. 동시에 둘이 잡으면 한쪽은 "Vector cache is locked by another scorer"로 실패한다. 그래서 CLI는 native-search worker를 띄우지 않는다. 위의 "worker thread 하나가 필요하다"는 처음 판단을 이 측정으로 바꾼다.
  - lexical 색인: `LexicalIndex.open`은 Tantivy writer lock을 잡으므로 앱이 열어 둔 동안 CLI는 못 연다.
- 그래서 CLI의 읽기 경로는 lease 없는 같은 프로세스 읽기다: `VectorIndex.load`(읽기 전용 적재)와 `MemoryReadSession`(읽기 전용 SQLite)을 직접 쓰고, 앱의 writer lease·writer lock은 건드리지 않는다.
  - lexical을 못 열면 text·morph 채널을 끄고 벡터 채널만 요청한다. 네이티브 읽기는 lexical 없이 text·morph를 켜면 `invalid-input`으로 거부하기 때문이다. 결과는 기존 degraded 계약으로 전달된다.
  - 벡터 색인 파일을 못 열면 빈 색인으로 대신해 읽기가 후보 없이 이어진다.
  - 스키마는 `assertDatabaseSchema`로 확인한다. 앱이 새 마이그레이션을 추가한 저장소는 올리지 않고 `storage_schema_unsupported`로 거부한다.
- 거부는 stderr에 JSON 한 줄(`{"error":{"code":…,"detail":…}}`)과 종료 코드 2다: `storage_not_found`, `storage_schema_unsupported`, `project_not_found`, `node_not_found`, `unexpected`. 성공은 stdout에 JSON 한 줄이고 종료 코드 0이다.
- 프로젝트 해석은 부르는 에이전트가 id를 모른다는 전제로 정한다(2026-11-08 사용자 지적): `--project-id <id>` → `--project <경로|이름>`(경로꼴이면 realPath로 정규화해 정확한 root, 없으면 그 경로를 품는 가장 깊은 등록 root) → 현재 작업 디렉터리에서 조상으로 올라가며 가장 깊은 등록 root → 그래도 없으면 거부. 숨긴 프로젝트도 대상이라 `listAll`을 쓴다.
- 해석에 실패하면 전역 검색으로 넘어가지 않고 `project_not_found`로 거부한다(사용자 결정, 2026-11-08). 권한·가시성의 기준이 없으면 무엇을 보여도 되는지 정할 수 없기 때문이다. detail에 cwd와 다음 수단(`projects` 명령)을 담는다.
- 발견용 `projects` 명령(읽기 전용)을 v1에 넣는다. id를 알 수단이 없으면 나머지 명령을 쓸 수 없다.
- 검색 범위는 기본이 교차 프로젝트(`search.find`의 기본값)이고 `--this-project-only`로 가둔다.
- 기억 CLI는 별도 bin과 **실행 파일 양쪽**에서 돈다(사용자 결정, 2026-11-08). 명령 정의는 `packages/memory-agent/src/cli/commands.ts` 하나이고 `memory-agent/memory-cli`로 내보낸다.
  - `context-agent`의 첫 인자는 열 폴더 경로이고 기존 파서는 `builtIns: []`에 옵션이 고정이라 하위 명령의 인자·플래그를 받지 못한다. 그래서 `apps/agent/server/main.ts`에서 `parseCommandLine` **이전에** 원시 인자 `args[0] === "memory"`를 가로채 기억 CLI에 넘기고 끝낸다(저장소 잠금·서버 기동 전).
  - 그 대가로 `memory`는 `acp`와 마찬가지로 첫 인자에서 예약어가 된다. 그 이름의 폴더는 `./memory`로 연다. usage에 적었다.

## 모델 요청은 앞 요청에 새 메시지만 붙여 보낸다 (2026-11-08)

- 계기: 같은 일을 시켜도 이 앱이 Claude Code보다 사용량을 많이 썼다. `api_usage_responses`를 보면 입력 비용의 약 85%가 1시간 캐시 쓰기였다. provider는 요청 앞부분이 앞 요청과 달라진 자리부터 캐시에 다시 쓰고, 그 값은 입력 단가의 2배다. 달라지는 곳은 둘이었다.
  - 메시지가 `leaveOutAt`을 넘은 뒤에는 step마다 빼는 자리가 조금씩 밀렸다. 요청마다 앞부분이 달라져 거의 전체를 다시 썼다.
  - 새 run의 첫 요청은 앞 run이 답한 도구 출력을 비웠다("직전 답변 run의 도구 결과 유지", 2026-10-12). 비운 자리 뒤가 모두 다시 쓰였다.
  - 두 경우 모두 "긴 대화 줄이기"(2026-09-17)의 "줄이기는 매 모델 호출 전에 저장된 대화에서 다시 계산한다"에서 나온다.
- 결정: 대화가 앞 요청 때의 대화에 메시지가 더해진 것뿐이면, 다음 요청은 앞 요청을 그대로 두고 새 메시지만 뒤에 붙인다(`nextRequestHistory`). 새 메시지도 미리보기와 빈 사용자 글 빼기는 거친다. 다음 경우에만 저장된 대화에서 다시 계산한다(`requestHistory`).
  - 붙이면 `leaveOutAt`을 넘을 때(`over-budget`)
  - `/compact`가 돌았을 때(`manual-compact`)
  - 대화가 앞 요청 때와 달라졌을 때(`conversation-changed`). 메시지 수정·삭제, 모델 전환 뒤 복원이 다르게 나온 경우다.
  - 앞 요청이 없거나, provider가 그것을 캐시하는 시간이 지났을 때(`no-previous`)
- 2026-09-17의 "매 모델 호출 전에 다시 계산한다"를 이것으로 바꾼다. 저장하는 대화를 줄이지 않는다는 원칙은 그대로다.
- 앞 요청은 세션마다 provider가 캐시하는 동안만 메모리에 둔다(`LastRequests`, `RunModel.promptCacheFor`). 그 뒤의 요청은 어차피 캐시를 못 읽으므로, 답한 출력을 비운 작은 요청으로 다시 계산해 보낸다. 앱을 다시 켜도 첫 요청은 다시 계산한다. 서브에이전트는 run 안에서만 이어 붙인다.
  - Anthropic 구독은 요청한 보존(`long` 1시간, `short` 5분)이다.
  - OpenAI 구독은 자동 캐시이고 이 endpoint는 보존 필드를 받지 않는다. 문서의 5~10분 중 짧은 쪽인 5분으로 본다.
  - compatible 서버는 캐시 시간을 밝히지 않으므로 5분으로 본다.
- 그래서 바뀌는 것:
  - 답한 도구 출력 비우기, 턴 요약 블록, step 요약 블록은 다시 계산하는 요청부터 보낸다. 그 전까지는 원문이 그대로 간다. 요청은 조금 길어지지만 캐시를 다시 쓰지 않는다.
  - retrieval appendix는 찾은 것만 run 동안 기억하고, 그 run의 요청들은 같은 appendix를 보낸다. 찾은 것이 없거나 검색이 실패하면 다음 새 턴이나 다시 계산하는 요청에서 다시 찾는다. 이어 붙일 때는 새 사용자 턴 바로 앞에 넣어 앞 요청을 건드리지 않는다. 앞 요청에 이미 있는 appendix는 다시 넣지 않는다. run 도중 합류한 사용자 메시지 앞에 같은 appendix가 한 번 더 실리던 것을 막는다. 그래서 이어 붙이는 동안은 앞 run들의 appendix도 각자 자기 사용자 턴 앞에 남는다. 다시 계산하면 지금 run의 appendix 하나만 남는다.
  - step 요약은 run 안에서 다시 계산하는 요청이 처음 보낸다. 그래서 요약하지 않은 step이 `leaveOutAt`의 절반을 넘고, 방금 보낸 요청에 블록만큼의 step이 더해지면 `leaveOutAt`을 넘을 때 만들기 시작한다. 절반에서 바로 만들면 `leaveOutAt` 전에 끝나는 run에서 요약 호출이 버려졌다. 블록만큼 앞서 시작하므로 다시 계산하는 순간에 대개 준비돼 있다.
  - 답한 도구 출력의 이미지도 다시 계산할 때까지 남는다. 그래서 추정에 이미지를 넣는다. 크기를 읽지 않고 하나에 4,784토큰(Anthropic 고해상도 모델의 문서 최대치)으로 센다. 전에는 글과 tool call만 셌고, run 첫 step은 provider가 센 입력 수가 없어 이미지가 셈 밖이었다.
  - 요청마다 `model request history` 로그를 남긴다. 어떻게 만들었는지(`appended` 또는 다시 계산한 이유), 앞 요청의 메시지를 몇 개 그대로 두었는지, 추정 토큰, compaction 단계를 적는다. 캐시를 깨는 요청을 찾는 데 쓴다.
- 측정(2026-11-08): 저장된 긴 대화 6개에서 마지막 400 요청씩을 오프라인으로 다시 만들었다. 각 요청이 앞 요청과 공유하지 않는 뒷부분, 즉 캐시에 새로 쓰일 양을 추정 토큰으로 쟀다. 창은 200K로 두었다.
  - 새로 쓰는 양: 46,541,364 → 3,659,241(−92%). 보내는 양: 152,183,156 → 195,160,063(+28%).
  - Opus 5.5 단가(쓰기 2배, 읽기 0.05배)로 바꾸면 입력 비용이 약 83% 준다.
  - 한 대화(614cf1e5…)는 진행 중인 run 하나가 `leaveOutAt`보다 커서 다시 계산해도 넘쳤다. 그래서 요청의 절반가량을 다시 계산했다. 빼는 자리가 그대로라 새로 쓰는 양은 이 대화에서도 89% 줄었다.
- 미룬 것: 창 크기를 `/v1/models`의 `max_input_tokens`(Opus 5.5는 1M)에서 읽는 일. 지금은 구독 Anthropic 창을 200K로 본다. 1M으로 읽으면 `leaveOutAt`이 550K가 되어, 이어 붙이는 요청마다 읽는 양이 약 2.2배가 된다. 긴 문맥이 필요한지와 그 비용을 보고 정한다.
- cache-cold 관측으로 다시 계산하던 동작은 지운다(같은 날 리뷰 뒤). provider가 캐시를 하나도 읽지 못했다고 알리면, 그 다음 요청을 다시 계산하고 사용자 턴이 셋 이상이면 마지막 2턴만 남겼다(`leftOutEarly`).
  - 못 읽은 그 요청은 이미 캐시에 썼다. 이어 붙이면 그것을 읽는데, 다시 계산하면 한 번 더 쓴다. 앱을 다시 켜거나 오래 쉰 뒤마다 둘째 요청이 그랬다. dev 로그에서도 다시 켠 뒤 둘째 요청이 `cache-cold`로 다시 계산됐다.
  - 캐시가 식었는지는 이제 첫 요청 전에 시간으로 안다(`promptCacheFor`). 그 요청을 다시 계산하므로 관측은 쓰지 않는다.
  - 관측 id 저장(`ContextUsage.observationId`)과 소비 기록(`memory-agent/consumed-cold-usage`)도 지운다. 예전 행의 그 값은 읽지 않는다.
  - 2026-09-25의 "명시적 cache-cold one-shot은 별개로 유지한다"를 이것으로 바꾼다.
- provider가 추정보다 더 센 양을 run을 넘어 이어 쓴다(같은 날 dev 확인 뒤).
  - 이 양은 run 안에서만 기억했다. 그래서 run의 첫 요청은 추정만 보고 보냈다. dev를 다시 켠 뒤 614cf1e5의 첫 요청은 추정이 60,898토큰이었는데 provider는 약 171K로 셌다. 200K 창의 상한(약 184K) 바로 아래였고, 이어 붙인 run 첫 요청은 상한을 넘을 수 있었다.
  - 이제 사용량 저장(`ContextUsage`)에 그 요청의 추정(`estimatedTokens`)을 같이 남긴다. 다음 run은 첫 요청부터 `inputTokens − estimatedTokens`만큼 상한을 낮춰 본다(`measuredOverhead`). 저장한 값이라 앱을 다시 켜도 이어진다.
  - 이 양은 고정값으로 더한다. 실제 차이는 메시지가 늘면 같이 는다. 이 대화는 tokenizer 차이로 추정이 약 2.5배 낮았다. 그래도 run 사이에 느는 것은 앞 run의 답과 새 사용자 턴뿐이라 오차가 작다. 모델을 바꾸면 첫 요청은 이전 모델의 값으로 정하고, 그 요청의 사용량부터 새 값을 쓴다.

## 채팅 임포트를 CLI에서 헤드리스로 실행한다 (2026-11-08)

- 사용자 결정: 앱을 안 쓰고 CLI만 쓰는 사람에게는 임포트가 없으면 기억 검색도 빈 저장소라 쓸모가 없다. 그래서 다른 에이전트 대화 가져오기를 CLI 명령으로 제공하고(`context-agent memory import`), **색인까지** 한다(선택지 B2). 앱 API에 위임하는 방식은 CLI 단독 사용자에게 의미가 없어 버렸다.
- 임포트는 쓰기라 조회 명령과 규칙이 다르다. 앱이 쓰는 `<저장소>/backend.lock`을 같이 잡고, 이미 잡혀 있으면 **선점하지 않고** `storage_locked`(detail에 그쪽 port·instanceId·pid)로 거부한다. 앱이 켜져 있으면 앱이 알아서 가져오므로 실질 손해가 없다. 앱 API로 위임하는 경로는 넣지 않았고 추후 검토로 남긴다.
- 그래서 잠금 획득 코드를 `apps/agent/server/dev-safety.ts`에서 `packages/memory-agent/src/runtime/storage-lock.ts`로 옮겼다(`memory-agent/storage-lock`). 잠금 파일 경로·레코드 형식·죽은 잠금 회수 규칙은 그대로고, 앱 서버는 이제 이 모듈 위에서 기존 Promise 계약만 유지한다. CLI 소유자는 서비스하는 포트가 없어 `port: 0`으로 적는다.
- 조립은 `memoryAgentLayer` 전체가 아니라 임포트·색인에 필요한 것만 세운다(`src/cli/writable-storage.ts`): StorageRoot, Database(여기서 마이그레이션이 돈다), GlobalConfig, AppEvents, Projects, Embedder, ModelDownloads, VectorIndex, Indexer, Importer(watching=false). 칸반·채팅·도구·프로바이더·MCP·스킬·OAuth는 뺐다. 빈 폴더를 가리키면 저장소를 만들고 마이그레이션한 뒤 가져온다 — 앱을 한 번도 안 띄운 사람이 첫 사용자다.
- 해석(LLM 호출)은 기본으로 끈다(사용자 동의). CLI에는 프로바이더 로그인이 없기 때문이다. `--interpret`을 주면 이번 실행 동안만 `importsInterpret`을 켜고, 끝나면 찾았던 값으로 되돌린다.
- 색인 실패는 거부가 아니다. 임포트는 이미 성공했으므로 종료 코드 0으로 끝내고 결과의 `indexed.reason`과 `unindexed`에 남은 백로그와 이유를 적는다. `--no-index`도 같은 모양으로 알린다.
- 현황 조회 `memory import-status`는 잠금을 잡지 않는 읽기 전용이라 앱이 떠 있어도 답한다(`src/cli/import-status.ts`). 그래서 `readOnlyMemoryLayer`가 읽기 전용 연결의 `SqlClient`도 같이 내보낸다.
- 출력 계약은 조회 명령과 같다: 성공은 stdout에 JSON 한 줄과 종료 코드 0, 거부는 stderr에 `{"error":{"code":…,"detail":…}}` 한 줄과 종료 코드 2. 새 코드는 `storage_locked`·`storage_lock_failed`·`storage_open_failed`·`import_failed`다.
- 넣지 않은 것: `--source`로 한 소스만 가져오기. 임포트 패스 API에 소스별 필터가 없어 worker 프로토콜까지 바꿔야 하는데, 두 소스를 다 훑는 비용이 작아 미뤘다.
- 확인(2026-11-08): 합성 Claude Code 트랜스크립트를 둔 임시 홈에서 CLI 조립만으로 저장소를 만들고 import worker를 띄워 패스가 끝났고, 색인 뒤 `find-memory`가 그 대화를 찾았다. 잠금을 쥔 상태에서는 `StorageLockHeld`로 거부하고 잠금 파일을 그대로 뒀다(`tests/cli/import.test.ts`).

## 작업 알림은 system prompt가 아니라 run에 합류하는 메시지로 보낸다 (2026-11-08)

- 계기: 이어 붙이기(같은 날) 뒤에도 run 안에서 캐시를 통째로 다시 쓰는 요청이 남았다. dev의 614cf1e5 run에서 캐시를 못 읽은 요청 7개 중 3개가 백그라운드 작업 알림이 온 바로 다음 요청이었다.
  - 서브에이전트 hook이 알림을 그 요청 하나의 system prompt에 붙였다. Anthropic은 tools, system, messages 순으로 캐시를 찾으므로 그 요청은 tools(9,809토큰)만 읽고 대화 전체(12만~17만 토큰)를 1시간 캐시 단가(입력의 2배)로 다시 썼다.
  - 다음 요청은 알림이 빠져 그 앞 요청의 캐시를 읽었다. 다시 쓴 캐시는 한 번도 읽히지 않았다.
- `api_usage_responses`로 센 크기: Anthropic run 안 요청 중 앞 요청의 절반도 캐시에서 읽지 못한 391개 중 98개가 알림 전달 직후였고, 그 요청들이 다시 쓴 양은 약 1,050만 토큰이다.
  - 사용자 run은 시작할 때도 쌓인 알림을 system prompt에 넣었다. 앞 run과 1시간 안에 시작한 run 177개 중 58개가 tools만 읽었다(system이 바뀜). 그중 알림 때문인 것은 따로 세지 못했다.
- 결정(사용자 선택): 알림은 오케스트레이터 메시지(`orchestrator.next: "run"`)로 대화에 합류한다. 모델 호출 직전 `joining` hook이 넣으므로 대화에 저장되고, 화면에는 오케스트레이터 말풍선("진행 중인 작업에 알림")으로 보인다. 뒤 요청들은 그 메시지를 같은 자리에 그대로 보내므로 앞부분 캐시가 유지된다.
  - 사용자 run도 시작할 때 알림을 system prompt에 넣지 않고, 첫 모델 호출 전에 같은 메시지로 받는다. 자동 후속 run은 지금처럼 시작 메시지에 알림을 담는다.
  - 2026-10-31 "자동 후속 run은 오케스트레이터가 보내는 메시지로 시작한다"의 "사용자 run과 승인 재개 run은 알림을 지금처럼 system prompt로 받는다"를 이것으로 바꾼다. 거기서 걱정한 호출과 결과 사이 끼어들기는 생기지 않는다. 합류는 그 step의 결과가 모두 들어온 뒤, 모델 호출 직전에 한다.
- run 시작 판정: compaction은 마지막 user 메시지를 진행 중인 run의 시작으로 봤다. 합류한 알림을 run 시작으로 보면 그 앞의 run 지시와 step이 leave-out 대상이 되고 step 요약 블록이 어긋난다. 그래서 `next: "run"`인 오케스트레이터 메시지는 run 시작으로 세지 않는다(`startsRun`). 사용자 턴 순번(`userTurns`)에서 빠지는 것은 전과 같다.
- 남은 것:
  - 화면은 run이 끝나고 대화를 다시 읽을 때 말풍선을 보인다. run 도중에는 아직 보이지 않는다.
  - 큐에 있던 사용자 메시지가 run 도중 합류해도 compaction은 그것을 run 시작으로 본다. 이번에 바꾸지 않았다.
  - 실패한 run이 돌려준 알림(`release`)은 다음 run에서 다시 전달된다. 첫 전달이 대화에 남으므로 같은 알림이 두 번 보일 수 있다. 자동 후속 run의 시작 메시지에서도 전부터 그랬다.
  - run 사이에 system prompt가 바뀌는 다른 원인(workflow 지침, 스킬·작업 공간 안내 등)은 따로 잰다.

## leaveOutAt을 넘어 다시 계산하는 요청은 절반까지 내린다 (2026-11-08)

- 계기: 이어 붙이기를 적용한 뒤 dev 대화 614cf1e5(요청 114개)에서 `over-budget` 재계산 6번 중 2번이 요약만 하고 멈췄다. 요약으로 추정이 `leaveOutAt` 아래가 되면 leave-out하지 않았기 때문이다.
  - 그 두 요청의 실제 크기는 169,806토큰과 211,602토큰이었다. 상한(183,616) 바로 아래이거나 그 위였다.
  - 각각 6 step 뒤와 1 step 뒤에 다시 재계산했다. 두 번 더 쓴 양(139,330 + 183,513토큰)이 이 대화 입력 비용의 약 10%였다.
- 결정: `leaveOutAt`을 넘어 다시 계산하는 요청은 요약을 먼저 넣는다. 그래도 절반(`keptOf`)보다 크면 절반까지 내린다. 다른 이유(`no-previous`, `/compact`, 대화 변경)로 다시 계산할 때는 전처럼 `leaveOutAt`을 넘을 때만 내린다.
- 근거: 크기 P를 S로 다시 계산하면, 그 쓰기 비용(S × 쓰기 단가)을 다음 재계산까지의 step 수((P − S) ÷ step당 증가량)로 나눠 낸다. S가 P에 가까울수록 step당 비용이 커진다. 그래서 다시 계산할 때는 깊게 내리는 편이 싸다. 쌓인 변경을 한꺼번에 반영할 때를 정하는 연구(CADOC, arXiv 2609.37012)의 규칙에서도 같은 결론이 나온다.
- 재생: 같은 대화의 step별 증가량으로 다시 돌렸다. 한 번 걸러 한 번 요약에서 멈추는 경우보다 한 번에 절반까지 내리는 경우가 입력 비용이 약 33% 적었다(1시간 캐시 쓰기 2배, 읽기 0.05배 기준). 표본은 대화 하나다.
- 남은 것: 추정 보정은 따로 정한다.
  - 지금처럼 차이를 고정값으로 더하면, 재계산 직후 실제 크기를 평균 47% 틀렸다. 비율로 보정하면 14%, 고정분(system과 도구 정의)을 따로 두면 10%였다.
  - 그래서 "절반"이 실제로는 약 100–118K에서 멈춘다. 의도한 크기는 창의 27.5%다.
  - 비율 보정을 하려면 system과 도구 정의의 추정이 hook까지 와야 한다.

## 도구 정의나 system prompt가 바뀐 요청은 다시 계산한다 (2026-11-08)

- 계기: 이어 붙이기를 적용한 뒤 dev 대화 614cf1e5의 run 시작 4번 중 3번이 캐시를 거의 읽지 못했다.
  - 19:00 run: Plan 승인으로 workflow phase가 `plan`에서 `execute`로 바뀌었다. phase마다 제공하는 도구와 system prompt가 달라 tools부터 캐시를 하나도 읽지 못했다(`cache_read` 0, 쓰기 193,644토큰).
  - 19:16 run: 사용자가 시작한 run의 시작 알림이 system prompt에 들어갔다. 같은 날의 결정("작업 알림은 system prompt가 아니라 run에 합류하는 메시지로 보낸다")으로 없어졌다.
  - 18:51 run: phase는 `plan` 그대로였는데 도구 정의 중간부터 달라졌다(`cache_read` 5,063). 저장된 기록으로는 어느 도구인지 가릴 수 없었다.
  - 19:00 run은 그렇게 전부 다시 쓴 뒤 36초 안에 `over-budget` 재계산을 두 번 더 했다.
- 결정: 요청이 앞 요청의 도구 정의(이름, 설명, 인자 schema)나 system prompt와 다르면 `tools-changed` 또는 `system-changed`로 다시 계산한다. provider는 요청을 앞에서부터 캐시하므로, 앞부분이 바뀐 요청은 메시지를 어차피 모두 새로 쓴다. 그때 줄이면 같은 쓰기 한 번으로 끝난다.
  - 이를 위해 run loop의 `StepRequest`가 그 step이 제공하는 tools를 들고, toolkit은 hook을 거친 `request.tools`로 만든다.
  - `tools-changed`면 `model request history` 로그에 바뀐 도구 이름(`changedTools`)을 남긴다. 18:51 같은 경우가 다시 생기면 원인을 바로 가릴 수 있다.
- 남은 것: phase가 바뀔 때 도구와 system prompt가 바뀌는 것 자체는 그대로다. 막으려면 도구 목록을 phase와 무관하게 두고 호출할 때 거부하며, phase 안내를 메시지로 보내야 한다. 범위가 커서 따로 정한다.

## 앞 메시지를 빼면 그 안의 사용자 말을 node id와 함께 남긴다 (2026-11-08)

- 계기: 이어 붙이기를 적용한 뒤 dev 대화 614cf1e5에서 `over-budget` 재계산이 메시지 376개를 174개로 줄였다. 빠진 약 200개 자리에는 "N개를 뺐다, find_memory로 찾아라"라는 표지 하나만 남았다.
  - 빠진 부분에는 턴 요약 블록과 원문 턴이 함께 있었다. 그래서 사용자가 정한 것과 제약이 요청에서 모두 사라졌다.
  - 요약 메시지는 스스로를 "단서일 뿐이고 결정은 사용자 말뿐"이라고 적는다. 그런데 정작 사용자 말은 남지 않았다.
- 검토한 것: 요약이 쌓이면 요약을 다시 요약해 합치는 방식. 버렸다. 요약은 다시 요약할수록 근거에서 멀어지고, 결정은 사용자 말뿐이라는 원칙과도 맞지 않는다. 근거는 find_memory, read_evidence로 다시 끌어올 수 있으니 남길 것은 결정과 다시 찾을 단서다.
- 결정: leave-out이 앞 메시지를 빼면, 표지에 빠진 턴의 사용자 말을 원문 그대로 node id와 함께 남긴다.
  - 요약으로 보내던 턴도 포함한다. 블록의 `end`는 누적값이라, 빠진 요약 중 마지막 블록의 `end`와 빠진 원문 턴 수를 더하면 빠진 턴 수가 된다.
  - 뒤의 사용자 메시지가 정정하거나 철회한 말은 뺀다. 판정은 find_memory, read_evidence와 같은 규칙(`changeAuthoritySql`)으로 한다(`Nodes.userMessages`).
  - 턴과 기록은 순서대로 맞춘다. 기록되지 않은 턴이나 사용자가 되돌린 가지의 기록은 짝이 없으면 건너뛴다.
  - 최신 말부터 요약 블록 하나 크기(`summaryCharacters`, 6,000자)까지 남긴다. 말 하나는 요약기가 사용자 노드를 읽는 길이(`userMessageCharacters`, 3,000자)까지 자른다. 나머지는 개수와 find_memory 안내만 남긴다.
  - 사용자 말을 메모리에서 읽지 않는 history(subagent, 모델 handoff, 평가)는 `CompactionSources.userMessages`가 없으니 표지가 전과 같다.
- 실측: 614cf1e5의 사용자 말은 13개, 합계 887자, 가장 긴 것 239자였다. 정정·철회된 것은 없었다. 모두 표지에 들어가고 늘어나는 양은 약 500토큰이다(그 요청 추정 33,059토큰).
- 남은 것: 얼마나 도움이 되는지 평가하는 방법(빠진 뒤 결정을 지키는지, 근거를 다시 찾는지)은 따로 정한다.

## 큰 배열을 통째로 복사하지 않는다 (2026-11-08)

- 계기: 큰 데이터를 불필요하게 복제하는 코드를 정리하기 전에 먼저 쟀다. 실제 DB 사본에서 `v8.getHeapStatistics().total_allocated_bytes`와 heap sampling으로 할당량을, 523개 세션에서 시간을 쟀다.
  - retrieval appendix: 세션 노드 전체를 읽고 요청의 모든 메시지와 비교해 7.7초, 7.7GB를 할당했다.
  - sessionMessages: 88ms, 1GB. 턴 요약은 143MB, BTW는 부모 대화 3,600만 자를 읽었다.
  - 임베딩 배치(5만 개)는 1.19GB였다.
- 결정: 필요한 노드만 SQL에서 읽는다(`5290988f`, `4cfcf3ff`, `15e2f5f5`).
  - retrieval appendix는 검색 결과만 요청에 이미 있는지 확인한다. 4–14ms가 됐다.
  - 턴 요약은 사용자 노드와 요약할 구간(`Nodes.between`)만, BTW는 부모의 사용자·assistant 노드(`Nodes.ofKinds`)만 읽는다. 각각 52MB 이하, 20만 자가 됐다.
- 결정: fold 단계마다 누적값 전체를 복사하지 않는다. 단계마다 복사하면 길이의 제곱만큼 할당한다.
  - 원소마다 결과를 내는 fold는 `Array.mapAccum`으로 결과를 한 번에 만든다. 누적값을 계속 키워야 하면 구조를 공유하는 `Chunk`·`HashMap`·`HashSet`에 담는다.
  - sessionMessages는 16–25ms, 32–37MB, 임베딩 배치는 15.7MB가 됐다.
  - `RunHook.joining`은 hook마다 대화를 이어 붙여 넘기지 않는다. 모든 hook이 단계를 시작할 때의 대화를 받고, 준 메시지는 hook 순서대로 한 번에 붙인다(`63b4022d`). 지금 joining hook은 큐 전달과 subagent 알림뿐이라 동작은 같다.
- 결정: 이어진 원소를 묶거나 고정 크기로 자를 때는 Effect `Iterable.groupWith`·`Iterable.chunksOf`를 쓴다. 같은 이름의 `Array` 함수는 `chop`이 조각마다 나머지 배열을 `slice`로 복사해서 조각 수 × 길이만큼 할당한다. 5만 개 배치에서 `Array.groupWith`가 353MB를 할당했다. 직접 만든 `runsOf`·`piecesOf`(`src/slices.ts`)도 지웠다.
- 결정: 위 두 패턴은 저장소가 직접 쓴 Oxlint 플러그인 `allocation`(`lint/allocation`)이 잡는다(`1a29a53c`).
  - 가져온 코드인 anti-slop과 섞지 않는다(위 "anti-slop 플러그인은 가져온 코드라서" 결정).
  - 규칙은 warn이다. 사용자 결정: 소스에서 규칙을 끄는 주석은 쓰지 않는다. 크기가 작은 fold도 코드를 고친다.
- 확인: 바꾼 함수는 HEAD 사본과 같은 입력으로 출력을 비교했다. 실제 세션 523개, 임의 입력으로 배치 3,000번, BTW 묶기 20,000번, 비밀값 구간 합치기 30,000번, 벡터 군집 20,000번이다.
- 참고: `memory/graph.ts`의 탐색 후보 정리(`improving`)는 같은 작업이지만 다른 세션의 커밋 `8217f111`에 함께 들어갔다.
- 결정: `filter`·`map`이 만든 배열을 다음 호출이 한 번 읽고 버리면 고친다. `allocation/no-intermediate-array` 규칙이 잡는다(`106eec4f`).
  - `filter(p).length`는 `Array.countBy`로 센다. 20만 개에서 2.79MB가 0.01MB가 됐다.
  - `map().map()`처럼 같은 함수를 잇는 체인은 하나로 합친다. 체인이 `some`·`every`·`find`로 끝나면 원소를 한 번 읽으며 판단한다.
  - `filter().map()`은 그대로 둔다. 20만 개에서 `filter.map` 3.59MB를 `Array.filterMap`(Result)으로 바꾸면 6.05MB, Iterable 체인으로 바꾸면 19.11MB였다. 원소마다 `Result`나 iterator 결과 객체를 만들기 때문이다. `Array.from(set, f)`도 `[...set].map(f)`보다 많이 할당했다(14.92MB, 3.23MB).
  - 사용자 결정: `map().filter()`는 고친다. `map`이 버릴 원소까지 변환한다. 조건이 원본을 읽으면 `filter`를 먼저 하고(20만 개 필드 비교에서 5.76MB가 5.23MB), 변환한 값을 봐야 하면 `Array.filterMap`을 쓴다(`86f5fbd2`, `1e6b8b2a`). 규칙도 이것을 잡는다(`e4c40a2f`).
- 결정: 배열을 spread로 합치는 코드(`[...a, ...b]`, 약 160곳)는 바꾸지 않는다.
  - 큰 배열에서는 `concat`보다 2.4배 할당한다. 하지만 합치는 배열은 대부분 도구·프롬프트·섹션처럼 작다. 가장 큰 경우인 모델 step마다의 대화 복사도 메시지 5,000개에서 step당 103KB·3.6µs(`concat`은 43KB·1.7µs)라 모델 호출 옆에서 의미가 없다.
  - `concat`은 원소가 배열이면 그 원소까지 펼친다. 기계적으로 바꾸면 이 차이로 동작이 바뀔 수 있다.
  - 호출 인자 spread(`Math.max(...xs)`, `push(...xs)`)는 원소가 20만 개쯤이면 stack을 넘긴다. 지금 쓰는 곳은 모두 목록 수·세트 수·한 줄의 항목처럼 작은 쪽을 펼친다.
- 결정: 같은 기준으로 자주 지나는 경로를 더 줄였다.
  - Goal tick과 카드 확인이 읽는 human decision, relayed 승인, provider retry 실행은 payload 필드로 SQL에서 거른다(`OwnerWorkflowStorage.executionsWith`, `fb42f972`). 결정 2,000건과 다른 실행 5,000건에서 한 번에 20.65MB·13.7ms가 0.15MB·1.2ms가 됐다. `workflow_name` 인덱스는 1.23ms를 0.73ms로 줄일 뿐이라 만들지 않았다.
  - 첨부 이미지는 run마다 한 번만 읽어 inline한다(`943cd30d`). 전에는 모델 step마다 이미지 파일(최대 2MB)을 읽고 base64로 바꿨다.
  - 근거 페이지는 노드 텍스트를 페이지마다 다시 색인하지 않는다(`fa980b71`). 10MB tool result를 세 페이지 읽을 때 39.3MB·34ms가 13.2MB·11ms가 됐다. `Effect.when`으로 감싼 `remember(...)`가 인자를 먼저 평가해서 tool_result가 아닌 노드도 매번 인코딩하던 것도 없앴다.
  - AGENTS.md 목록은 항목마다 `lstat`하지 않고 `readDirectoryEntries`의 type을 쓴다(`cf111f35`). 이 저장소에서 run마다 637ms·217MB가 179ms·43.9MB가 됐다.
- 고친 버그: Work Trace task 상세가 세션의 처음 500개 이벤트에서 task 이벤트를 고르던 것을, task의 최신 500개를 SQL에서 고르게 고쳤다(`6ed54e95`).

## run-state 이벤트마다 보드 이력을 다시 계산하지 않는다 (2026-11-08)

- 계기: `Workflows.get`이 무거워 보였지만, 라이브 DB에서 한 번에 0.25–0.6ms였다. run-state 이벤트 하나마다 열린 탭이 함께 다시 부르는 `Boards.view`가 28–67ms였다. 최근 revision 201개의 Plan(활성 보드에서 2.58MB)을 모두 decode하고 카드를 다시 encode해 앞 revision과 비교했다.
- 결정: revision을 저장할 때 세션의 바로 앞 revision과 카드를 비교해, 바뀐 카드 id를 `workflow_board_changes`에 둔다(`6f746afd`, 마이그레이션 v94).
  - revision은 고치지 않으므로(update trigger) 이 비교는 저장할 때 한 번이면 된다. revision은 세션을 지울 때만 함께 지워진다.
  - `workflow_state_revisions`에 열을 더하지 않고 표를 따로 만든다. 새 열은 `plan_json` 뒤에 저장돼, 읽을 때마다 Plan의 overflow page를 지나간다.
  - 기존 revision은 마이그레이션의 `migrateBoardChanges`가 같은 비교로 채운다. Plan을 읽지 못한 revision은 변경을 남기지 않고, 다음 revision은 마지막으로 읽은 것과 비교한다. 그런 revision은 전에도 보드를 띄우지 못했다.
  - view는 창(최근 revision 200개) 안의 변경 행만 읽고, 이력에 보일 30개의 ledger detail만 따로 읽는다. 창은 그대로 두어 보이는 이력과 마지막 변경이 같다.
- 확인: bench 사본(58개 세션)과 라이브 DB 사본(62개 세션)에서 모든 view가 HEAD와 같았다. revision 243개 세션의 view가 68.5MB·97ms에서 0.9MB·2ms, 라이브 사본의 가장 큰 view는 68.1MB·68ms에서 1.0MB·1ms가 됐다. backfill 자체는 0.4초쯤이다. 마이그레이션이 있을 때마다 도는 `PRAGMA foreign_key_check`가 이 DB들에서 7–12초 걸린다.
- 같이 고친 것(`9f1fdaad`): 칸반 보드 look이 기다리지 않고 되풀이되던 경우 둘과, 쌓인 poke 수만큼 look하던 것.
  - Goal이 바뀌어 배정을 멈춘 동안 verify 카드의 통합을 다시 시작하지 않는다. 통합이 바로 끝나며 보드를 깨워 카드가 분류될 때까지 look이 쉬지 않고 돌았다. 이 경우는 관찰할 수 있는 값이 없어 회귀 테스트가 없다.
  - look마다 file overlap notice를 지우고 다시 기록해 같은 notice가 매번 상대 보드를 깨웠다. 서로 기다리는 두 Goal이 번갈아 쉬지 않고 돌았다. 이제 이전 look에 없던 notice만 깨운다.
- 같이 고친 것(`91374e2a`): run이 없는 세션의 상태 조회가 고칠 것이 없어도 `BEGIN IMMEDIATE`로 시작했다. 다른 연결이 쓰기 잠금을 들고 있으면 앱의 유일한 연결을 쥔 채 최대 30초 기다렸다. 이제 먼저 읽고 고칠 것이 있을 때만 트랜잭션을 연다.
- 남은 것: 페이지는 이벤트를 하나씩 받아 키마다 refetch하고, TanStack Query가 진행 중 요청을 취소해도 `appCall`이 AbortSignal을 넘기지 않아 서버는 취소된 요청도 끝까지 처리한다. api 함수마다 signal을 받아야 해서 이번에 고치지 않았다.
- 결정: 같은 기준으로 자주 지나는 경로의 읽기를 줄였다. 실제 DB 사본(4GB)에서 쟀다.
  - 보드 조회는 revision마다 ledger 전체 대신 plan과 마지막 ledger detail만 읽는다(`45d45b9f`). 할당 106MB, 265ms가 67MB, 67ms가 됐다.
  - 토큰 추정은 ASCII 밖 글자를 배열로 세지 않는다(`02ee5222`). 2,700만 자 세션 한 번에 71MB, 155ms가 39MB, 44ms가 됐다.
  - 노드 저장은 `RETURNING seq`만 받는다(`f8ad45f5`). 78만 자 노드 한 번에 1.82MB가 0.01MB가 됐다.
  - tool_call 노드에 tool call id 부분 인덱스를 만든다(`38021194`). 조회가 18~64ms에서 0.04ms가 됐다.

## native 소유자와 세대 게이트는 Layer에서 받는다 (2026-11-09)

- 계기: `native-vector-index.ts`와 `vector-index.ts`에 `anti-slop-effect/no-service-constructor-imports` 끄기 주석 3개가 남아 있었다. 벡터 색인이 `makeNativeOwner`와 `makePublication`을 직접 불렀다. `VectorIndex.layer`는 `makeNativeVectorIndex`를 import해 두 모듈이 서로 import했다.
- 결정: 벡터 색인은 `NativeOwner`와 `NativePublication`을 yield한다.
  - 소유자 Layer는 `native-vector-index.ts` 안에서 DB 파일 경로·worker 파일·epoch·색인 폴더를 정하고 `NativeOwner.layer`를 연다. 여는 실패는 전처럼 `VectorIndexError`(`open`)로 바꾼다. 그래서 lease를 다른 프로세스가 쥐었을 때의 시작 안내가 그대로다.
  - 세대 게이트는 `NativePublication.layer`가 context의 소유자 epoch으로 만든다. 게이트는 소유자 하나에 하나씩, 그 소유자와 함께 생기고 먼저 닫힌다.
  - VectorIndex Layer는 구현 쪽의 `nativeVectorIndexLayer`다. `VectorIndex`는 `VectorIndexApi` 태그만 남아 두 모듈의 순환 import가 없어졌다.
- 테스트: `embedding-concurrency.test.ts`는 모듈 export 대신 `NativeOwner.layer`를 spy해 소유자의 save를 멈춘다.

## 구독 응답이 도중에 끊기면 transport 코드를 남긴다 (2026-11-09)

- 계기: Anthropic 구독 run이 "Subscription provider stream failed."로 끝났다. 로그에는 `SubscriptionStreamFailed:ResponseInterrupted`만 남았다. 응답 헤더와 이벤트를 받은 뒤 본문 읽기가 실패했다는 것까지만 알 수 있었다. `sseEvents`가 본문 읽기 오류를 버리고 사유 없는 `ResponseInterrupted`를 만들었기 때문이다. 연결이 왜 끊겼는지는 알 수 없었고, 사용자 문구도 실패했다는 말뿐이었다.
- 결정: `ResponseInterrupted`에 `codes`를 둔다. 끊긴 본문 읽기 오류의 cause 사슬에서 `errorCodesOf`로 모은 transport 코드다. undici는 소켓이 닫힌 본문을 `TypeError: terminated`로 끝내고, cause에 `SocketError`(`UND_ERR_SOCKET`)를 단다. 응답이 없거나 `retry`·너무 큰 사건으로 끝나면 `codes`는 빈 배열이다.
  - 어댑터는 이벤트를 받은 뒤의 실패도 `ResponseInterrupted`로 옮기되, client가 준 `codes`를 그대로 둔다.
  - `SubscriptionStreamFailed.message`는 compatible의 `Disconnected`와 같은 문장이다: `Anthropic API connection closed before the answer finished: UND_ERR_SOCKET`. 사용자에게 보이는 실패 문구와 `subscription model request failed` 로그의 `detail`이 이 문장이다.
- 재시도는 이번에도 더하지 않는다. 끊긴 응답의 자동 재시도는 compatible과 함께 정한다("답 도중 끊긴 호환 연결은 `Disconnected`로 실패한다 (2026-11-03)").

## 쿼리 플래너 통계를 둔다 (2026-11-09)

- 계기: dev span 7.8시간에서 `Interpreter.runPending` 안의 SQL 문장 하나가 2,465ms, 이어진 수십 개가 50–120ms였다. 기억 검색이 결과마다 부르는 `unconfirmedOf`·`supersededBy`(`memory/search.ts`)였다. DB에 `sqlite_stat1`이 없어 플래너가 `nodes_project (project_id=? AND seq>?)`로 그 노드 뒤의 프로젝트 노드를 모두 훑었다. 라이브 DB 사본(6.29GB)의 22.5만 노드 프로젝트에서 차가울 때 2.16초, 따뜻할 때 71–80ms였다. 통계가 있으면 `interpretations_target`·`edges_to`부터 읽어 0.008ms다.
- 결정: `PlannerStatistics.layer`(`db/planner-statistics.ts`)가 앱이 시작하면 모든 표, 이후 한 시간마다 이 연결이 질의한 표의 통계를 만든다. SQLite가 오래 여는 연결에 권하는 `PRAGMA optimize=0x10002`와 주기적 `PRAGMA optimize`를 따른다.
  - `PRAGMA optimize`를 직접 돌리지 않고, 계획만 받아(`0x10003`·`0x3`) `ANALYZE`를 표 하나씩 실행한다. 차가운 사본의 첫 분석은 전체 1.3–5.3초, 가장 큰 표 하나가 1.2초였다. 동기 `DatabaseSync`라 한 번에 돌리면 그동안 이벤트 루프가 멈춘다. 표 사이에는 앱의 statement가 연결을 쓴다. 시작할 때도 서비스를 기다리게 하지 않고 fiber에서 돈다.
  - `analysis_limit = 1000`이다. SQLite는 100–1000을 권한다. 따뜻한 사본에서 전체 분석이 93ms(제한 없으면 405ms)였다.
- 결정: 비우는 표는 통계를 만들지 않는다(`drainedTables`): 변경 저널, 트랜잭션 안에서만 쓰는 permit, 큐, 기한이 지나면 지우는 run log.
  - 사본을 분석한 때 `workflow_run_log_entries`는 run 하나의 66행, `lexical_changes`는 2행이었다. 그 통계로 run log 페이지 읽기가 `(run_id, cursor)` 인덱스 대신 모든 run의 cursor 범위를, lexical 반영 뒤 지우기가 rowid 범위 대신 표 전체를 훑는 플랜이 됐다. 긴 답이나 가져오기로 표가 찬 뒤에도 그 플랜이 남는다.
  - 통계가 없는 표는 플래너가 큰 표로 가정한다. 통계가 하나도 없던 지금까지의 플랜과 같다.
- 확인: 소스의 `sql` 템플릿 613개를 뽑아(값은 `?`, `sql.in`은 `(?)`) 사본에서 통계 전후 플랜을 비교했다. 582개가 prepare됐고 24개가 바뀌었다. 모두 더 좁은 인덱스로 옮겨 가거나(`node_refs_ref (ref=?)`로 시작하는 참조 조회, `session_id`와 `project_id`를 함께 거는 조회의 `nodes_session`) 작은 표의 조인 순서만 바뀌었다. 제한 없이 모든 표를 분석했을 때는 39개가 바뀌었고, 그중 위의 run log 읽기와 lexical 지우기는 비우는 표를 빼자 그대로가 됐다.

## topic을 이름으로 찾는 부분 인덱스를 둔다 (2026-11-09)

- 계기: `Interpreter.runPending`의 커밋 트랜잭션이 7.3초·5.4초·2.1초 걸렸다. 쓰기 잠금을 쥔 채 `topicByLabel`(`memory/interpret.ts`)을 라벨마다 불렀고, 한 번에 0.4초쯤이었다. `kind = 'topic'`을 거를 인덱스가 없어 `nodes_project`로 프로젝트의 노드를 모두 읽었다. WHERE 맨 앞의 `meaningfulNodeFilter`가 행마다 `trim(text)`을 해서 큰 tool_result의 overflow page까지 읽었다. 그동안 같은 연결을 기다린 kanban 문장 4개가 각각 3.6초 걸렸다.
- 결정: 마이그레이션 v95가 `nodes_topic_label ON nodes(project_id, lower(text)) WHERE kind = 'topic'`을 만든다. topic은 노드 55만 개 중 5,596개라 인덱스가 작다.
  - 쿼리는 그대로다. 통계가 없어도 플래너가 이 인덱스를 고른다.
  - `topicsOf`(최근 topic 50개)도 이 인덱스로 읽고 seq로 정렬한다. 5.8ms가 3.5ms가 됐다.
- 확인: 라이브 사본의 22.5만 노드 프로젝트에서 라벨 조회가 370–388ms에서 0.003–0.009ms가 됐다. 인덱스를 만드는 데 1.6초 걸렸다.

## run log 이벤트를 문장 하나로 쓴다 (2026-11-09)

- 계기: 채팅 한 번의 dev span에 `RunLog.append` 트랜잭션이 19,615개, 초당 22개쯤 있었다. 모델 답의 AG-UI 이벤트마다 `BEGIN IMMEDIATE`, binding 조회, closure 조회, `INSERT`, `COMMIT`의 문장 5개였다. 연결이 하나라 그동안 다른 statement는 lease를 기다렸다.
- 결정: `sqliteRunLog`의 append는 `INSERT … SELECT … WHERE EXISTS(binding) AND NOT EXISTS(closure) RETURNING cursor` 한 문장으로 쓴다. 문장 하나는 그 자체로 원자적이라 트랜잭션이 필요 없다.
  - 쓰이지 않았으면(binding이 다르거나 log가 닫혔으면) 전의 확인 트랜잭션으로 다시 간다. 거부 사유의 순서는 전과 같다: binding, closure, 이벤트. 이벤트 인코딩이 실패하면 처음부터 확인 경로로 간다.
  - 쓴 뒤의 신호(`signals.written`)는 전처럼 커밋 뒤에 보낸다.
- 확인: 앱의 `SqlClient`로 같은 이벤트를 3,000번 쓰면 append 하나가 164µs에서 30µs가 됐다(따뜻한 두 번째 측정). SQLite만 직접 부르면 97.6µs와 91.5µs라, 줄어든 것은 대부분 문장 수만큼의 lease·span·왕복이다.

## 실행하지 않는 칸반 보드는 바뀔 때 본다 (2026-11-09)

- 계기: dev span 7.9시간 내내 5초마다 SQL 45개 묶음이 돌았다(5,699번, 한 번에 12ms). Plan이 `ready`(phase `goal`)이고 카드 9개가 모두 blocked인 보드 하나의 look이었다. 카드마다 `attempts.ladder`를 따로 읽어 그중 9문장이 ladder였다.
- 결정: Plan이 실행 중이 아니고 도는 attempt도 없는 보드의 look은 `idle`로 끝난다. idle 보드는 5초 대신 1분(`idlePollInterval`)마다 본다.
  - 그런 보드를 바꾸는 것은 사람이나 모델이다. 보드 편집, phase·Goal 제어, 모델의 workflow·kanban 도구, 사람 결정의 요청·답·닫기는 모두 세션 `run-state` 이벤트를 낸다. 루프가 자기 세션의 `run-state`를 구독해 그때 바로 본다. poke, 기록된 outcome, 스케줄러 wakeup, integration 끝의 신호도 그대로다.
  - 1분은 신호 없이 바뀐 경우를 놓치지 않는 상한이다. 실행 중이거나 attempt가 도는 보드는 5초 그대로다. backoff가 끝나는 때와 dead letter에는 신호가 없다.
  - `start`는 이미 도는 루프도 깨운다. 전에는 `onlyIfMissing`이라 다음 poll까지 기다렸다.
  - 루프 자신의 카드 이동도 `run-state`를 내서 그 뒤 한 번 더 본다. 그 look은 바꿀 것이 없으면 이벤트를 내지 않으므로 거기서 멈춘다.
- 결정: 카드 ladder는 `attempts.ladders(goalInstanceId)`로 Goal의 것을 한 번에 읽는다. look과 보드 화면(`KanbanBoardActions.view`)이 쓴다.
- 확인: 새 테스트는 poll이 50ms인 설정에서도 idle 보드가 300ms 동안 카드를 맡기지 않다가 `run-state` 이벤트 뒤에 끝까지 진행하는지 본다.

## 스킬 카탈로그는 캐시 없이 함께 읽는다 (2026-11-09)

- 계기: run마다 부르는 `Skills.catalog`가 SKILL.md 61–68개를 하나씩 읽었다. dev span에서 p50 172ms, 최대 1,076ms였다. 스킬마다 폴더 `lstat`, SKILL.md `exists`와 `lstat`, 열기·`fstat`·읽기·닫기를 차례로 기다렸다.
- 결정: 캐시는 두지 않는다. 스킬은 사람이 다른 에이전트나 편집기로 언제든 바꾸고, 카탈로그는 부를 때의 디스크를 보여야 한다. 대신 기다림을 줄인다.
  - 세 scope(builtin, global, project)를 함께 읽고, scope 안에서는 스킬 16개씩 함께 읽는다. 결과 순서는 폴더 이름 순서 그대로다.
  - 동시 개수: 이 저장소의 스킬 61개에서 하나씩은 30–42ms, 4·8개는 16–20ms, 16개는 10–14ms, 제한 없이는 9ms였다. 스킬 하나가 파일 하나를 열고 있으므로, 폴더에 스킬이 수천 개여도 한 번에 여는 파일 수가 16을 넘지 않게 했다.
  - 폴더의 type은 `readDirectoryEntries`가 준 것을 쓰고, 모를 때만 `lstat`한다(`AGENTS.md`를 찾을 때와 같다). SKILL.md는 `exists` 없이 `lstat` 하나로 보고, NotFound면 스킬이 아니다. 링크를 따르지 않는 것은 같다.
- 확인: 바꾸기 전과 후의 카탈로그 JSON(스킬 61개, problem 1개, contentHash 포함)이 같았다. 같은 측정에서 p50이 27–59ms에서 10–12ms가 됐다.

## DB 파일 줄이기는 앱을 닫고 CLI로 한다 (2026-11-09)

- 계기: 라이브 DB 6.29 GB 중 4.06 GB(66%)가 빈 페이지였다. 2026-11-04 전에 만든 파일이라 `auto_vacuum`이 0이고, `FreePages`가 돌려줄 수 없다. 사본에 전체 `VACUUM`을 돌리니 41.5초 걸려 1.97 GB가 됐다.
- 결정: `context-agent memory compact`(`src/cli/compact.ts`)가 `PRAGMA auto_vacuum = INCREMENTAL`, `VACUUM`, `PRAGMA wal_checkpoint(TRUNCATE)`를 차례로 돌린다. 그 뒤로는 `FreePages`가 빈 페이지를 조금씩 돌려준다.
  - 2026-11-04 "새 DB는 빈 페이지를 조금씩 돌려준다"에 남긴 "사용자가 직접 실행하는 설정 동작"을 CLI 명령으로 바꾼다. 앱의 연결은 동기 `DatabaseSync` 하나라서, 설정 화면에서 돌려도 `VACUUM`이 끝날 때까지 이벤트 루프와 모든 요청이 멈춘다. 다른 연결의 쓰기도 잠금 재시도(30초)를 넘겨 실패한다. 앱이 꺼져 있을 때만 돌릴 수 있으니, 앱 밖의 명령이 맞다.
  - `memory import`처럼 `backend.lock`을 잡고, 앱이 쥐고 있으면 빼앗지 않고 `storage_locked`로 거부한다. DB 파일이 없으면 `storage_not_found`, SQLite가 실패하면(대개 디스크 부족) `compact_failed`다.
  - 연 DB는 앱처럼 마이그레이션한다. 다음 앱 시작이 같은 일을 하므로 달라지는 것이 없다.
  - 결과 JSON은 전후의 DB 크기·빈 페이지 크기·incremental 여부다. 내용은 담지 않는다.
- 확인: 테스트가 auto_vacuum 0인 파일을 빈 페이지 0의 incremental 파일로 바꾸고, 잠금을 쥔 동안은 거부하는지 본다(`tests/cli/compact.test.ts`). CLI 진입점으로 6.2 MB 파일이 1.3 MB가 됐다.

## 보드 대상 브랜치는 Goal에 작업이 생기기 전까지 바꿀 수 있다 (2026-11-09)

- 계기: 세션 `037aa142`에서 사용자가 프로젝트 checkout을 `proj-airwallex-transfer`에서 `proj-sdui-renderer`로 바꿨지만 보드 대상 브랜치는 시작할 때 기록한 그대로였다. `GoalSchedules.register`는 `INSERT OR IGNORE`라 보드를 재시작해도 값이 남는다. Goal 브랜치도 시작할 때의 HEAD에서 잘려 카드 worktree에 새 브랜치 커밋이 없었고, 카드 9개가 모두 멈췄다. 대상 브랜치를 바꾸는 도구도 화면도 없어 새 Goal을 만드는 것밖에 길이 없었다.
- 결정: `KanbanBoardActions.retarget`이 프로젝트에 지금 checkout된 브랜치를 대상으로 삼고 Goal 브랜치(`ctx/goal/<id>`)를 그 HEAD로 옮긴다. 모델은 `edit_kanban_board`의 `retarget` 작업으로, 화면은 Goal 스케줄 패널의 "현재 브랜치로 바꾸기"(kanbanAction `Retarget`)로 부른다.
  - 대상 이름만 바꾸지 않는다. Goal 브랜치가 이전 대상 위에 있으므로, 이름만 바꾸면 카드는 여전히 새 브랜치 커밋을 못 보고 마지막 merge 때 이전 브랜치의 커밋이 새 대상으로 들어간다.
  - 브랜치 이름은 받지 않는다. 브랜치 흐름 5의 "Goal을 시작한 사용자 브랜치" 규칙을 지금 checkout으로 다시 잇고, 모델이 아무 브랜치나 고르지 못하게 한다.
  - Goal에 자기 작업이 없을 때만 옮긴다. worktree 보드이고, merge 상태가 없고, 카드 브랜치(`ctx/card/<id>/*`, 취소한 카드 것 포함)가 없고, Goal 브랜치의 커밋이 모두 이전 대상이나 새 대상에 있어야 한다. 아니면 `not_worktree`·`merge_started`·`detached_head`·`cards_started`·`goal_has_work`로 거절하고 아무것도 쓰지 않는다. 카드 브랜치는 이전 Goal HEAD에서 시작했으므로, 이어 쓰면 이전 브랜치의 커밋이 squash에 섞인다. 카드 작업을 새 브랜치로 옮기는 일(cherry-pick 등)은 하지 않는다.
  - 새 카드 브랜치는 Goal 락 아래에서 Goal HEAD로 먼저 만들고, worktree는 그 뒤에 붙인다. retarget도 같은 락 안에서 카드 브랜치를 확인하고 ref를 옮기므로, 그사이에 카드가 이전 HEAD에서 시작하지 못한다. 락 순서는 squash·sync와 같은 Goal → 카드다.
  - git ref를 먼저 옮기고 스케줄을 쓴다. 그 사이에 멈추면 다시 retarget하면 된다. Goal 브랜치가 이미 새 대상의 HEAD라 같은 검사를 통과한다.
- 확인: git 테스트가 작업 전 Goal 브랜치를 새 브랜치로 옮긴 뒤 카드가 새 브랜치 파일을 보는지, 카드 브랜치가 있으면 `CardsStarted`, squash 커밋이 있으면 `GoalHasWork`로 답하고 ref를 그대로 두는지 본다. 보드 테스트가 detached HEAD 거절, 대상 갱신, 카드 브랜치가 생긴 뒤의 거절을 본다.

## 모델에게 보내고 받는 형식은 `_tag`를 쓰지 않는다 (2026-11-09)

- 사용자 결정: 2026-10-21 "판별 키가 다른 도메인 유니온도 `_tag`로 통일한다"의 "모델 답 JSON의 판별 키도 `_tag`다"를 거둔다. `_tag`는 Effect 헬퍼를 위한 앱 안의 규칙이고, 모델이 쓰는 도구 인자와 답 JSON에는 그 형식이 뜻하는 평범한 키(`decision`, `action` 등)를 쓴다. 경계에서 한 번 디코드해 앱의 태그 유니온으로 바꾼다. 앱 코드의 `_tag` 규칙은 그대로다.
- improve 해석 답은 `{"decision":"skip"|"improve",...}`다. `Schema.toTaggedUnion("decision")`으로 디코드해 `.match`로 `ItemInterpretation`을 만든다.
- 사용자 결정: `edit_kanban_board`는 도구 하나로 둔다. 작업별 도구로 다시 나누는 안도 봤지만, 토큰 때문에 일곱 도구를 하나로 합친 결정(2026-10-24 "시스템 프롬프트와 도구 설명은 규칙을 한 곳에만 둔다"의 `edit_kanban_board`)을 따른다. 바꾸는 것은 키다.
  - `edit.action`이 작업을 고른다: `split`·`merge`·`cancel`·`move`·`requeue`·`settle_change_request`·`apply_goal_change`·`retarget`.
  - `apply_goal_change`의 판정은 `verdict` 키다: `continue`·`amend`·`stop`·`replace`·`needs_decision`.
  - `settle_change_request`의 `decision`은 `apply`·`reassign`·`reject` 문자열이다. `reject`는 사용자에게 보일 `reason`이 있어야 디코드된다. 그래서 이 작업만 JSON Schema 갈래가 둘이다.
  - 핸들러가 `KanbanBoardActions`의 `GoalChangeVerdict`·`ChangeDecision` 태그 유니온으로 바꾼다. 화면의 `BoardIntent`와 API는 앱 안쪽이라 그대로다.
- 결정: 거절된 `move`는 카드의 지금 상태(`status`)와 거기서 갈 수 있는 상태(`allowed`)를 함께 답한다. 계기는 `edit_kanban_board` 호출 22건 중 4건이 `card_status_changed`·`card_transition_invalid`였던 것이다. `from`은 모델이 보드를 잘못 읽은 것을 막아 주므로 필수로 둔다. 대신 거절 답만 보고 한 번에 다시 고를 수 있게 한다.

## Goal 모드는 Goal에 도달할 때까지 계획자와 실행자가 나눠서 돈다 (2026-11-09)

- 계기: 세션 `037aa142`의 Goal 모드는 run 하나로 끝났다. 자동 이어가기(`WorkflowExecution.canContinue`)는 phase가 execute·verify일 때만 돌고, Goal 모드 지시문은 "이번 run 안에서" 하라고만 한다. 그래서 "이어서 해줘"마다 한 조각(P1, P2, FrameBlock, 지갑)만 하고 멈췄고, "할일이 없을때까지"에도 외부 blocker 하나에서 턴을 끝냈다. Goal은 v9(outcome 8개)인데 Plan은 Goal v7 기준에 카드 0개였고, Goal verification은 조각마다 덮여 outcome별 진척이 어디에도 없었다. 채팅 모델 하나가 계획·실행·판정을 다 하며 135k 토큰 컨텍스트에서 가까운 일만 골랐다.
- 사용자 결정: Goal 모드는 Goal에 도달할 때까지 Plan → 실행 → 검증을 되풀이한다. Plan이 끝났는데 outcome이 남으면 계획자가 다음 Plan을 쓴다. Goal 완료는 모든 outcome이 검증자 근거로 덮일 때만이다.
- 사용자 결정: 새 Plan 승인은 프로젝트 권한 모드를 따른다.
  - `full`: 바로 실행한다. 보드와 대화에 새 Plan을 알린다.
  - `auto`: `PermissionClassifier`가 Plan을 심사한다. Goal의 constraints·nonGoals 안이고 보호 브랜치 merge·push·외부 API처럼 되돌릴 수 없는 일이 없으면 실행하고, 아니면 사용자를 기다린다.
  - `ask`: Plan마다 사용자 승인을 기다린다. 승인하면 루프가 이어진다.
  - Plan 승인은 실행 허락일 뿐이다. 안의 도구 호출은 모드별 권한을 그대로 거친다.
- 사용자 결정: 역할을 나눈다. 계획자(Goal 오케스트레이터)는 Goal·outcome 장부·Plan·반복 실패 진단·Goal 완료 판단을 맡고 코드를 고치지 않는다. 실행자(카드 에이전트)는 카드 하나를 맡아 근거와 함께 보고하고 Plan·Goal을 고치지 않는다. 검증자는 카드 수용 기준과 outcome 달성을 판정만 한다.
  - Goal 모드는 칸반이 아닌 세션도 이 분리로 돈다. git이 아니면 카드를 순차로 돌린다. 그래서 Goal 모드의 채팅 모델은 코드를 직접 고치지 않는다.
  - 계획자는 대화 전체가 아니라 Goal, outcome 장부, 보드, 최근 카드 보고서, 사용자 메시지만 받고 깨어난다. 대화가 길어져도 계획 품질이 떨어지지 않게 한다.
  - 같은 이유로 되풀이되는 실패는 재시도로 넘기지 않고 계획자의 원인 진단으로 올린다. 11/2 같은 세션의 카드 검증 거절 약 150건은 브랜치가 어긋난 환경 문제였는데 requeue만 반복됐다.
- 사용자 결정: 계획자·실행자·검증자 모델을 따로 고를 수 있다. 비워 두면 지금처럼 선택된 모델(`ActiveProvider.selected`)을 쓴다.
- 멈춤: blocker는 사용자 결정·권한·외부 의존·반복 실패뿐이고, 그 전에 독립적인 일을 먼저 끝낸다. Plan을 바꿔도 새로 끝난 outcome이 없는 일이 이어지면 멈춘다.
- 순서: ① 역할별 모델 설정 ② outcome 장부(조각 결과가 Goal verification을 덮지 않음) ③ Goal 모드 루프(다음 Plan 작성, 권한 모드별 승인, 칸반이 아닌 세션의 카드 실행) ④ 계획자 컨텍스트 압축과 반복 실패 진단 ⑤ 카드가 모두 취소된 Plan 닫기. ②는 아래 "outcome 장부와 이어 쓰는 Plan, Plan 모드는 카드를 사용자가 승인하는 Goal이다"로 넓혔다.
- 구현: ① 계획자·실행자·검증자 모델은 전역 설정 `plannerModel`·`executorModel`·`verifierModel`이다. 카드 에이전트는 실행자, 카드·Goal 검증기는 검증자, 칸반 보드로 실행 중인 대화의 채팅 run은 계획자 모델로 돈다. 저장할 때 공급자 목록에 그 모델과 추론 단계가 있어야 하고, 전역 선택은 바꾸지 않는다.

## outcome 장부와 이어 쓰는 Plan, Plan 모드는 카드를 사용자가 승인하는 Goal이다 (2026-11-09)

- 계기(DB 조사, Goal 22개·Plan 버전 67개):
  - 완료된 Goal 8개 모두 outcome(2~9개)과 근거를 짝짓지 않은 자유 문장 근거만 있다. 짝짓기를 강제하는 `criterionMappings`는 provenance Goal 2개에만 쓰였고, `fab823f6`에서는 모델이 outcome 번호·문장·노드 id를 맞추지 못해 도구 입력 오류가 10번 났다.
  - Goal 버전이 바뀐 30번 중 outcome 목록이 그대로인 것은 1번이다. 같은 문장인데 번호가 바뀐 것이 28개, 고쳐진 107개 중 42개는 거의 같은 문장이지만 대개 조건이 붙었다("로그인" → "로그인(OTP 포함)"). 번호로도 문장으로도 이어 붙일 수 없고, 바뀐 문장의 이전 근거를 믿을 수 없다.
  - Plan step id는 버전을 넘어 대체로 남지만(278개) 그중 162개(58%)는 내용이 바뀌었다. 최신 Plan step 140개 중 31개(22%)는 검증·테스트·스모크 step이다. 카드 계약 필드 Outcome·Boundaries·Risk는 한 번도 쓰이지 않았다.
  - Goal phase의 revision 23개 중 22개가 이전 Goal 버전의 Plan을 들고 있었다. Plan만 완료하는 기록은 `goal_completion_required`로 거절되므로, Plan이 끝나도 outcome이 남아 다음 Plan을 쓰는 상태를 지금 상태 기계로 나타낼 수 없다.
- 사용자 결정: Plan 모드와 Goal 모드는 같은 워크플로다. 계획자·실행자·검증자, outcome 장부, 이어 쓰는 Plan은 모드와 관계없이 같다.
  - Goal 모드: 계획자가 첫 카드를 혼자 쓰고 바로 실행한다.
  - Plan 모드: 계획자가 사용자와 outcome과 첫 카드를 구체화하고, 사용자가 승인한 카드만 실행한다. 계획자가 뒤에 카드를 새로 만들 때도 매번 사용자가 승인한다.
  - Goal 모드에서 더하는 카드의 승인은 프로젝트 권한 모드를 따른다(위 결정의 ask·auto·full).
  - 권한 모드는 도구 행동을 해도 되는지를, Plan 모드의 카드 승인은 어떤 일을 범위에 넣을지를 정한다. 그래서 Plan 모드에서는 권한 모드가 full이어도 새 카드를 사용자가 승인한다. 두 모드의 차이는 새 카드를 누가 승인하는지 하나다(처음에는 첫 카드만 사용자가 승인하고 뒤는 권한 모드를 따른다고 적었다가 같은 날 바꿨다).
  - 채팅 모델이 Plan을 직접 실행하는 경로는 없앤다. 모델이 직접 고치는 일은 chat에만 남는다. git이 아닌 프로젝트는 카드를 메인 폴더에서 순차로 실행한다.
- 결정: outcome에 계획자가 정하는 고정 id(`O1`처럼)를 붙인다. Goal을 고쳐도 같은 id는 같은 outcome이다.
- 결정: outcome 장부는 Goal과 따로 둔다. outcome id마다 상태(`open`·`met`·`needs_recheck`)와 근거(카드, 검증 run, 판정)를 쌓는다. Goal verification을 덮어쓰지 않는다.
  - `met`은 검증자의 판정으로만 된다. 실행자나 계획자가 바꾸지 못한다.
  - outcome 문장이 바뀌면 `needs_recheck`가 된다. 근거는 이력으로 남고 `met`으로 세지 않는다. step도 같다: 같은 id라도 내용(제목·설명·수용 기준)이 바뀌면 이전 판정은 이력이다.
- 결정: Plan은 Goal 하나에 하나이고 이어 쓴다(보드). 다음 Plan을 쓴다는 것은 남은 outcome을 위한 카드를 더하는 것이다.
  - Plan은 혼자 완료되지 않는다. 장부의 outcome이 모두 `met`이면 Goal이 완료되고 Plan이 함께 닫힌다.
  - Plan은 Goal 버전이 아니라 outcome id에 묶인다. Goal을 고치면 문장이 바뀐 outcome을 맡은 카드만 다시 분류한다.
  - step은 `outcomes: [id]`로 자기가 맡은 outcome을 적는다. 쓰이지 않던 카드 계약 필드 Outcome은 이것으로 바꾼다.
  - 카드 수용 기준은 카드 검증자가, outcome 충족은 그 outcome을 맡은 카드가 모두 done일 때 검증자가 판정한다. 계획자는 검증 카드를 만들지 않는다.
  - 승인 단위는 Plan의 변경분(새로 더한 카드 묶음)이다.
- 결정: `criterionMappings`(모델이 outcome 번호와 노드 id를 짝짓는 방식)는 장부로 대체한다. 완료된 세션의 기록은 그대로 둔다. 진행 중인 Goal은 처음 읽을 때 outcome 순서대로 `O1, O2, …`를 붙이고 모두 `open`으로 시작한다.
- phase는 `chat`, 구체화, 실행 중, 완료로 줄인다. execute·verify는 세션 phase가 아니라 카드 루프 안의 상태가 된다.
- 순서: 2a outcome id·장부·step의 `outcomes`·내용이 바뀌면 판정 초기화 → 2b 이어 쓰는 Plan(Plan 단독 완료 제거, Goal 완료를 장부로 판정) → 2c 모드 통합(phase 정리, Plan 모드 = 새 카드마다 사용자 승인, 채팅 모델 직접 실행 제거) → 3 루프(다음 카드 작성, 권한 모드별 승인, 진척 없음 한도).
- 사용자 결정(3 루프): 새 카드가 승인을 기다리는 동안에도 이미 승인된 독립 카드는 계속 돈다. 승인을 기다리는 시간은 진척 없음 한도에 세지 않는다.
- 구현(2b 칸반): 보드의 merge는 카드가 모두 done이고 장부의 outcome이 모두 met일 때 시작한다(전에는 카드가 모두 done이면 시작했다). 그래서 merge가 끝난 뒤 카드가 더해져 merge되지 않은 채 남는 일이 없다.
  - merge가 일을 넘기면(merge됨, 수동 merge, PR 생성) 보드 루프가 `OutcomesMet` 전이로 Goal과 Plan을 함께 완료한다. Goal verification은 outcome별 판정 요약이다. worktree가 없는 Goal은 merge가 없으므로 outcome이 모두 met이면 바로 완료한다.
  - 칸반 보드에서 모델이 `update_workflow_progress`로 Goal·Plan 완료를 기록하면 `outcomes_complete_goal`로 거절한다. 칸반이 아닌 Goal의 완료 기록과 `criterionMappings`는 채팅 모델 직접 실행을 없애는 2c에서 함께 걷는다.
  - 모델에게 알리는 `cards_done`은 `outcomes_open`이 된다. 맡은 카드가 없거나 not_met인 outcome이 있으면 알리고, 모델은 그 outcome을 위한 카드를 더한다.
  - Goal을 고치면 이전 버전(`Workflows.goalAt`)과 비교해 문장이 바뀌거나 빠진 outcome을 맡은 끝나지 않은 카드만 보류한다(`AssignmentHold.cards`). 문장·제약·non-goal이 바뀌면 끝나지 않은 카드 모두다. 결정에는 outcome만 적었지만, 이 셋은 모든 카드의 범위를 바꾸므로 넓게 잡았다. 보류할 카드가 없으면 새 Goal 버전만 기록하고 보드는 그대로 돈다.
- 구현(2c 승인한 Plan은 보드가 실행): Plan을 승인하면(`setWorkflowPhase(execute)`) owner가 그 Goal의 칸반 보드를 시작한다. git이 아니면 순차 보드다. 보드 없이 실행 중인 Plan(이전에 승인한 것)은 run이 끝난 뒤 보드로 옮긴다. 보드를 시작하지 못하면 채팅이 대신 실행하지 않고, 자동 진행을 사용자에게 보이는 blocker로 멈춘다. 보드 패널의 "칸반으로 전환"이 다시 시도하는 길이다.
  - 채팅의 Plan 자동 이어가기(workflow follow-up, `canContinue`·`canResume`)를 없앤다. 승인한 Plan은 모두 보드가 실행하므로 이 경로는 닿지 않는다. 연속 진척 없음 한도는 3 루프에서 보드 기준으로 다시 둔다.
  - 사용자 턴 안에서 보드를 시작하지 않는다. 예약된 턴이 보드의 카드 이동으로 `workflow_changed` 거절을 받는다. 그래서 보드 없이 실행 중인 이전 Plan에 사용자가 말하면 그 턴은 예전처럼 execute 지시문으로 돌고, 턴이 끝나면 보드가 이어받는다. execute 지시문은 phase 정리에서 없앤다.
  - 화면은 승인한 뒤 실행 메시지를 보내지 않는다.
- 구현(2c Goal 모드): Goal phase의 채팅은 계획자다. 프로젝트 도구는 읽기만 하고, 워크플로 도구는 `update_goal`·`update_plan`·`edit_plan`·`start_new_goal`이다(`update_workflow_progress`는 뺀다). Goal과 outcome id, 모든 outcome을 위하는 카드의 ready Plan을 저장하면, run이 끝난 뒤 owner가 Plan을 승인하고 보드를 시작한다. Plan 모드에서 사용자가 승인하는 자리를 Goal 모드에서는 owner가 바로 채운다.
- 구현(2c·3 새 카드 승인): 실행 중인 보드에 계획자가 더한 카드(`edit_plan`의 add, `update_plan`의 새 step id)는 `PlanStep.approval`을 달고 backlog에서 기다린다. 루프는 이 카드를 배정하지 않고, 이미 승인된 카드는 계속 돈다.
  - 누가 승인하는지는 보드를 시작할 때 `kanban_goals.card_approval`에 남긴다. 사용자가 승인한 Plan, 보드 패널의 시작 버튼, 보드 없이 실행 중이던 이전 Plan은 `user`다. Goal 모드에서 owner가 승인한 Plan은 `permission`이다. 이 컬럼 전에 시작한 보드는 `user`로 읽는다.
  - `permission` 보드의 look이 프로젝트 권한 모드를 본다. full이면 승인한다. ask면 사용자를 기다린다. auto면 `CardApprovalReviewer`가 대기 카드를 한 번에 검토한다(계획자 모델의 `PermissionClassifier`, 입력은 Goal의 문장·제약·non-goal과 카드). 허용하지 않으면 그 판정(`review`)을 카드에 남기고 사용자를 기다린다. 검토한 카드는 다시 검토하지 않는다. 검토는 모델 호출이라 루프 옆 fiber에서 돈다.
  - 사용자는 카드 peek의 "승인"(`BoardIntent.Approve`)으로 승인하고, 거절은 카드 취소다. 모델은 `read_kanban_board`의 `awaitingApproval`로 본다.
  - 기존 카드를 대신하는 카드(split·merge·충돌 해결 카드)와 사용자가 더한 카드는 기다리지 않는다. 결정은 "새 카드"만 적었고, 대신하는 카드는 이미 승인된 일의 범위를 나눈 것이라 승인 대상에서 뺐다.
- 구현(3 진척 없음 한도): 보드가 루프 자신의 이유(`outcomes_open`, `replan_requested`, `goal_unverified`, `upstream_regressed`)로 계획자를 깨울 때마다 한 라운드로 센다. 새로 met된 outcome이 생기면 0부터 다시 센다. 세 라운드 동안 새로 met된 outcome이 없으면 이 이유들로는 계획자를 더 깨우지 않는다. 그리고 보드에 "자동 계획 멈춤"을 보인다. 이미 맡은 카드는 계속 돈다.
  - 사용자의 변경 요청과 Goal 변경은 사용자가 만든 이유라 멈춘 뒤에도 계획자를 깨운다. 승인 대기 카드가 outcome을 맡고 있으면 그 outcome은 열린 것이 아니므로 기다리는 동안은 세지 않는다.
  - 사용자가 대화에 말하면(`resumePlanner`) 0부터 다시 세고 보류했던 이유를 계획자에게 알린다. 라운드 수는 `kanban_goals.planner_rounds`·`planner_met`에 남아 재시작 뒤에도 이어진다.
  - 예전 채팅 경로의 한도는 두 턴이었다. 보드의 한 라운드는 카드를 더하고 그 카드가 끝나 판정까지 받는 긴 주기라서 세 번으로 정했다.
- 구현(지시문의 outcome 상태): 칸반 보드에서 도는 대화의 워크플로 지시문은 outcome마다 장부 상태(unplanned·in_progress·awaiting_check·met·not_met)와 판정 요약을 붙인다. 보드가 아닌 대화는 장부가 없어 상태를 붙이지 않는다. outcome 목록은 앞의 6개만 보이던 것을 모두 보인다(세션 `037aa142`의 Goal은 outcome이 8개였다).
- 구현(2c 채팅 모델의 완료 경로 제거): `update_workflow_progress`·`record_workflow_blocker` 도구와 `ProgressRecorded`·`RunFinished` 전이, 완료 근거 계산(`completion-evidence.ts`)을 없앤다. Goal은 보드의 `OutcomesMet`으로만 완료된다.
  - 저장된 Goal의 `completion`·`completionRequest`는 이제 아무도 쓰지 않지만, 예전 상태를 읽을 수 있게 Schema에 둔다.
  - Execute 지시문은 보드가 카드를 실행하고 검증자가 outcome을 판정한다고 알리고, 모델은 상태에 답하고 Plan을 고치거나 닫는다. Verify는 채팅 모델이 근거를 남길 때만 닿던 phase라서 같은 지시문을 쓴다. 두 phase는 phase 정리에서 하나로 합친다.
  - `controlGoal`의 거절은 `WorkflowTransitionRefused`로 합치고, API의 workflow 변경 거절 사유에서 더는 나오지 않는 값(`plan_missing`, `steps_incomplete`, `outcomes_complete_goal` 등)을 뺀다.
- 구현(phase 넷과 모드): phase는 chat·shaping·running·completed이고, Plan/Goal 모드는 `WorkflowState.mode`로 따로 둔다. revision 테이블에 `mode` 열을 더하고, 열이 NULL인 예전 revision은 그 버전이 쓴 그대로 읽는다(goal·plan phase는 shaping과 그 모드, execute·verify는 running). 사용자 요청은 phase 대신 이동(`WorkflowMove`: chat·plan·goal·run, API `SessionChange.Move`)이다. 규칙 파일의 phase 어휘(goal·plan·execute·verify)는 그대로 두고 `rulePhases`로 읽을 규칙을 정한다. shaping과 running의 채팅은 프로젝트를 읽기만 하므로, Execute 채팅이 승인 게이트를 거친 shell 검사를 돌리던 테스트는 지운다.
- 구현(채팅 진척 카운트 제거): 채팅은 Plan을 실행하지 않으므로 `WorkflowExecution`은 채팅 run의 진척(완료 step, 근거, 도구 결과 fingerprint)을 세지 않는다. 진척 없는 run 두 번의 `repeated_failure`와 의존성 막힘의 `dependency_stalled` blocker도 더는 만들지 않는다. 막힘과 반복 실패는 보드가 다룬다. 깨끗이 끝난 run은 Plan이 그대로면 `ready`가 되어 보드로 옮겨지고, 바뀌었으면 멈춘다. `no_progress_runs` 열과 진척 목록은 지우고, blocker 근거는 `workflow_blocker_evidence`로 옮긴다.
- 구현(화면): 워크플로 패널을 하나로 합친다. 제목은 모드와 단계(`Plan · 계획 중`, `Goal · 실행 중`, `완료`)이고, Goal 문장, 다음에 일어날 일, 보드 요약, 그 단계의 동작을 차례로 보인다. 전에는 Goal 모드의 구체화만 Goal 패널이고 나머지는 Plan 패널이어서, 실행 중인 Goal에서 일시 중지·중단이 사라지고 완료된 Goal에도 수정·실행 버튼이 남았다.
  - 보드 view(`BoardView.outcomes`)는 outcome마다 장부 상태를 싣고, 보드 요약은 outcome 체크리스트(`결과 n/m 충족`)를 카드 진행 위에 보인다. Goal은 outcome이 모두 충족돼야 끝나므로 카드 수보다 이 목록이 진척이다.
  - 실행 버튼은 Plan 모드에서만 `승인하고 실행`으로 보인다. Goal 모드는 owner가 승인한다. 보드 없이 실행 중인 예전 Plan은 `보드에서 이어서 실행`이다.
  - 실행 중인 보드에서 입력창의 모드를 바꾸거나 `Plan 수정`을 누르면 먼저 묻는다. running을 떠나면 보드가 새 카드를 맡기지 않기 때문이다. 직접 입력한 slash 명령은 묻지 않는다.
  - 패널은 대화 흐름이 아니라 입력창 위의 바로 둔다(t3code의 입력창 배너를 참고했다). 카드가 10개쯤인 Plan을 카드 목록으로 펼치면 패널이 채팅 화면을 거의 다 덮었다. 접으면 한 줄(모드·단계, Goal, 카드·결과 수, 다음 동작)이고, 펼치면 outcome과 카드를 24px 한 줄씩 제 높이 안에서 스크롤한다. 승인 전 Plan만 펼친 채로 열고, 실행 중에는 판단 필요·막힘·진행 중 카드가 앞에 온다.

## SQLite 연결은 `synchronous = NORMAL`로 쓴다 (2026-11-09)

- 계기: t3code와 툴콜 경로를 비교했다. 연결에 `synchronous`를 정하지 않아 기본값 FULL로 돌았고, Goal run은 AG-UI 이벤트 하나마다 autocommit `INSERT`를 하므로 이벤트마다 fsync했다. 연결이 하나라 그동안 다른 statement는 기다린다.
- 결정: `Database.make`에서 WAL 다음에 `PRAGMA synchronous = NORMAL`을 건다. WAL에서 NORMAL은 커밋마다가 아니라 체크포인트에서 sync한다.
  - 프로세스가 죽어도 커밋은 남는다. 전원이 꺼지거나 OS가 죽을 때만 마지막 커밋 몇 개를 잃을 수 있고, DB가 깨지지는 않는다. 로컬 앱의 실행 기록에는 이 정도로 충분하다고 본다.

## 도구 결과는 그 호출이 끝나는 대로 보낸다 (2026-11-09)

- 계기: `TOOL_CALL_RESULT`를 step의 모든 호출이 끝난 뒤(`settle`) 호출 순서로 보냈다. 5ms에 끝난 읽기도 옆에 30초짜리 호출이 있으면 화면에서 30초 동안 실행 중으로 보였다.
- 결정: 호출이 답을 얻으면(`answered`) 바로 `TOOL_CALL_RESULT`를 보낸다. 모델이 다음 요청에서 읽는 tool 메시지와 저장하는 대화는 전처럼 호출 순서다. 이벤트의 순서만 끝난 순서가 된다.
  - 화면(`chat-view.ts`)과 ACP 브리지는 결과를 `toolCallId`로 찾아 붙이므로 순서에 기대지 않는다.
  - 골든은 끝난 순서가 타이밍에 달려 있으므로 이어지는 결과 이벤트를 `toolCallId` 순서로 놓고 비교한다(`tests/golden/rows.ts`).

## run log는 밀린 이벤트를 한 문장으로 쓴다 (2026-11-09)

- 계기: dev span에서 Goal run의 `INSERT INTO workflow_run_log_entries`가 4,790번, p50 1.24ms였다. 같은 문장을 SQLite로만 쓰면 FULL 70µs, NORMAL 28µs라, 대부분은 fsync가 아니라 문장마다 드는 lease·span·왕복이다. 연결이 하나라 그동안 다른 statement가 기다린다.
- 결정: `filledLog`는 이벤트를 `Stream.runForEachArray`로 받아 `RunLog.appendAll`에 넘긴다. 앞 쓰기가 도는 동안 쌓인 이벤트가 한 번에 온다. 타이머로 더 기다리지 않으므로 이벤트가 밀리지 않으면 지금처럼 하나씩 쓴다(t3code의 group commit과 같은 방식).
  - SQLite log는 이벤트 JSON 배열을 `json_each`로 펼쳐 `INSERT … SELECT … ORDER BY key` 한 문장으로 쓴다. binding과 closure 조건은 `append`와 같고, 모두 쓰거나 하나도 쓰지 않는다. 쓰지 못했거나 이벤트 하나라도 검사에 걸리면 `append`를 차례로 불러, 거부 사유와 앞 이벤트가 남는 동작이 전과 같다.
  - 메모리 log는 한 번의 상태 변경으로 붙인다. 읽는 쪽은 변경 하나를 한 페이지로 받는다.
  - 델타를 합치지 않는다. 이벤트 수와 내용은 그대로라 화면, 재생, 골든이 달라지지 않는다.

## run이 다시 읽지 않는 쓰기는 run을 붙잡지 않는다 (2026-11-09)

- 계기: 모든 채팅이 SQLite 때문에 막힐 필요는 없다. step이 끝나면 다음 모델 요청 전에 그 step의 기억 노드 기록(`recordStep`: 비밀 가리기와 노드 transaction)을 기다렸다. 툴콜 사이 공백에 그대로 들어가는 시간이다.
- 기준: 쓰기를 늦춰도 되는지는 exactly-once가 필요한지와, 늦어진 동안 다시 읽는 자리가 틀린 답을 내는지로 가린다.

  | 쓰기                                                                      | 분류        | 이유                                                                                                                                                                           |
  | ------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | Goal 도구 장부(`owner_rpc_operations` reserve/settle)                     | 동기        | 재시작 뒤 부작용 있는 호출을 다시 하지 않으려고 실행 전에 커밋한다                                                                                                             |
  | run binding·closure, 승인·interrupt, Goal 상태 전이, 큐의 `markDelivered` | 동기        | 사람 결정이나 두 번 하면 안 되는 일의 기록이다                                                                                                                                 |
  | step의 기억 노드, 큐로 합류한 사용자 메시지의 노드                        | 뒤로        | 읽기는 덜 압축되거나 "아직 없음"으로 끝난다. `read_tool_result` 포인터는 노드를 찾은 뒤에만 주고(`memoryPointers`), 검색 색인은 run이 끝난 뒤 SQLite trigger 기록으로 반영한다 |
  | 답을 쓰는 동안 1초마다의 대화 스냅샷                                      | 뒤로        | 새로고침용이다. 끝의 저장보다 늦게 내려앉지 않도록 끝에서 기다린다                                                                                                             |
  | run log 이벤트                                                            | 이미 run 밖 | run은 큐에 넣기만 하고, 로그 쓰기는 따로 돈다(밀린 이벤트는 한 문장, 위 결정)                                                                                                  |
  | 끝의 `saveThread`·`endRun`                                                | 동기        | 다음 저장의 기준이고, run 끝 뒤의 일(색인 반영 등)이 이것을 본다                                                                                                               |

- 결정: `RunScope.inBackground`로 쓰기를 맡긴다. 맡긴 쓰기는 run 범위에서 맡긴 순서대로 하나씩 돈다. 앞 쓰기가 실패하면 뒤 쓰기는 돌지 않는다.
  - 다음 step은 기다리지 않는다. step을 시작할 때 이미 실패한 쓰기가 있으면 그 실패로 run을 멈춘다.
  - run은 끝을 저장하기 전에(완료, 사용자 대기, 실패, 취소 모두) 맡긴 쓰기를 모두 기다린다. 그래서 `ended` 훅, 끝의 `saveThread`, run 뒤의 lexical·벡터 색인 반영은 전과 같은 상태를 본다. 취소는 step fiber만 끊고 맡긴 쓰기는 끊지 않는다.
  - 기억 기록 훅(`makeRecordingHook`)은 step 노드를, 큐 전달(`QueueDelivery`)은 합류한 사용자 메시지 노드를 맡긴다. 두 쓰기가 같은 순서 체인을 타므로 노드 seq는 전처럼 시간 순서다(앞 step의 도구 노드, 그다음 합류한 사용자 말).
- 남는 차이: 프로세스가 기록 도중에 죽으면 전에는 step 끝에서 잃던 노드를, 이제는 다음 step이 시작된 뒤에도 잃을 수 있다. Goal 복구는 결과 노드가 없는 부작용 호출을 불확실로 보므로 보수적으로 남는다.

## 컬렉션은 Effect 타입으로 만들고 린트로 지킨다 (2026-11-09)

- 계기: `new Set(xs.map(f))`처럼 배열을 만들어 컬렉션에 한 번 복사하고 버리는 코드와, 경계에서 `ReadonlyMap`·`ReadonlySet`을 주고받는 코드가 패키지 곳곳에 남아 있었다. 2026-10-06 정책(native Map은 SDK·wire 형식·플랫폼 API 경계에만)을 사람이 리뷰로만 지켜 왔다.
- 결정:
  - `allocation/no-intermediate-array`가 `filter`·`map` 결과를 `new Set`·`new Map`·`Array.from`·`HashSet`/`HashMap`/`MutableHashSet`/`MutableHashMap`/`Chunk`의 `fromIterable`이 복사만 하는 경우도 보고한다. `Iterable.map`·`Iterable.filter`를 넘긴다.
  - `anti-slop-effect/no-native-collections`가 `packages/**`의 `new Set`·`new Map`을 오류로 막는다. 한 번 만들고 읽기만 하면 `HashSet`·`HashMap`, 제자리에서 바꾸면 `MutableHashSet`·`MutableHashMap`, 배열 중복 제거는 `Array.dedupe`를 쓴다. 순서가 드러나는 자리는 삽입 순서를 지키는 Mutable 변형이나 배열을 쓴다(HashMap·HashSet은 순서가 없다).
  - 패키지 함수의 경계(압축 원본 lookup, 리포트 근거 위치, 실패 span 조회 등)도 `HashMap`·`HashSet`으로 주고받고 `HashMap.get`의 `Option`으로 읽는다.
  - 예외는 소스 주석이 아니라 `vite.config.ts`의 파일 override로 둔다. 지금은 참조 동일성으로 방문한 스키마 노드를 세는 `tools/input-repair.ts`와, native `ReadonlySet` 타입인 `Logger.CurrentLoggers`에 넣는 테스트 세 개다.
  - `apps/agent`는 React prop이 native `ReadonlySet`을 받는 자리가 있어 이번 규칙 범위 밖이다.

## 가져오기 배치는 linked worktree 안의 기록되지 않은 폴더를 그대로 둔다 (2026-11-09)

- 계기: git linked worktree 안에서 만든 임시 폴더(예: 테스트가 `node_modules/.vp-tmp` 아래에 만든 fixture)를 cwd로 기록한 대화를 가져오면 `Projects.add`가 `not_found`로 거부됐다. `mainCheckout`은 `git rev-parse --show-toplevel --git-dir --git-common-dir`로 cwd가 linked worktree에 있음을 확인하고 `메인 체크아웃 + relative(top, real)`로 옮기는데, worktree 안의 기록되지 않은 폴더는 메인 체크아웃에 같은 자리가 없어 옮겨진 경로가 실제로 존재하지 않았다. `resolve`는 `firstSuccessOf`로 첫 후보를 채택하므로 `fs.exists` 폴백(`asRecorded`)까지 가지 못했다.
- 결정: `mainCheckout`의 매핑은 옮겨진 경로가 실제로 존재할 때만 채택한다(`fs.exists`). 존재하지 않으면 그 자리는 none이 되고, 배치는 기록된 cwd를 그대로 쓴다. 실제 worktree 대화(메인 체크아웃에 상응하는 자리가 있는)는 전과 같이 저장소 프로젝트로 들어간다.
- 검증: `tests/cli/import.test.ts`("imports a conversation the app never saw and finds it again")가 worktree 체크아웃에서 통과한다. 같은 원인으로 `src/kanban/git-worktrees.test.ts`의 "asks for sequential execution when the project is not a git repository"는 여전히 worktree 환경(저장소 안의 TMPDIR)에서 `UnsafeWorktreeBase`로 실패하는데, 이는 배치와 무관한 kanban 검사(작업 기지가 저장소 안에 있으면 거부)의 정상 동작이며 테스트 fixture가 저장소 안에 놓이는 환경 문제다.

## 임포트 배치: 매핑 경로가 갈 곳이 없으면 기록된 cwd로 되돌린다 (2026-11-10)

- 증상: 이 저장소의 카드 워크트리(메인 체크아웃의 링크드 git 워크트리)에서 임포트 회차를 돌리면 모든 기록이 `skipped not_found`로 남고 written 0·failed 0이었다. 테스트 임시 폴더(`node_modules/.vp-tmp` 아래)도 같은 링크드 워크트리 안에 생기므로, 10/17 결정의 1번 규칙이 그 cwd를 메인 체크아웃의 같은 상대 경로로 매핑했고, 그 경로는 메인에 없어 `projects.add`가 `ProjectRootRejected(not_found)`로 거부했다. 메인 체크아웃에서는 cwd가 링크드 워크트리가 아니라 매핑이 발동하지 않아 같은 테스트가 통과했다.
- 매핑을 존재 여부만으로 끊으면 다른 결함이 생긴다. 진짜 워크트리의 대화는 워크트리에서만 만든 하위 폴더(`apps` 등)를 가리키므로 메인 체크아웃에 그 경로가 없는 게 정상이고, 등록된 저장소 프로젝트가 그 경로를 이미 품고 있어 세션은 거기로 간다. 존재 검사로 매핑을 끊으면 그 대화가 워크트리 폴더를 별도 프로젝트로 등록해 버린다(`tests/memory/imports.test.ts`의 워크트리 케이스로 확인).
- 결정(`imports/checkouts.ts`): 링크드 워크트리 매핑은 매핑된 경로가 메인 체크아웃에 실제로 있거나, 그 경로가 이번 회차의 등록된 프로젝트 루트 하나 안에 있을 때만 쓴다. 둘 다 아니면 매핑을 내지 않고 기존 전략(fs.exists → 기록된 cwd)으로 넘어간다. 폴더가 있는 임시 폴더는 기록된 그대로 등록되고(메인 체크아웃과 같은 결과), 진짜 워크트리 대화는 저장소 프로젝트로 향한다. 세션 생성·프로젝트 등록·잠금 로직은 그대로다.
- 이 규칙은 git이 링크드 워크트리라고 증명한 경우에만 작동하므로, 이름이 닮은 폴더를 합치는 일은 여전히 없다. 등록된 저장소의 워크트리를 찾는 4번 규칙(holdsOnly 상위 폴더)과 독립이다.

## 앱 문구는 copy.ts 카탈로그에 두고 결정론적으로 검사한다 (2026-11-10)

- 계기: 앱 문구가 84개 파일 1,689줄에 흩어져 있었고, 용어(`Goal`/목표, `Plan`/계획, `outcome`/결과)와 말투(해요체 647, 합니다체 35, 해라체 19)가 섞여 있었다. 문구 대부분을 코딩 에이전트가 쓰는데, 스타일 지침(skill)은 쓸 때 참고만 할 뿐 결과를 검사하지 않는다.
- 결정:
  - 토스의 에러 메시지 시스템처럼 상황별 틀(`apps/agent/app/entry/shared/copy-templates.ts`)을 두고, 기능 디렉터리마다 그 틀을 채운 카탈로그 `copy.ts`를 둔다. 언어가 하나라서 i18n 런타임은 쓰지 않는다.
  - 어디에 쓰는지는 lint가 지킨다. `copy/no-inline-copy`가 `copy.ts` 밖의 한글 문자열·템플릿·JSX 텍스트를 막는다. 옮긴 디렉터리부터 `vite.config.ts` overrides로 켜고, 다 옮기면 전체에 켠다.
  - 무엇을 말하는지는 `tools/copy-check`가 결정론적으로 검사한다. 금지 표현(번역투, 이중 피동, 과한 경어, 줄표, 느낌표, 이모지), 용어집, 말투다. 말투는 Kiwi(`kiwi-nlp`, 개발 전용) 종결어미로 판정한다. 서술과 요청은 합니다체(`~습니다`, `~해 주십시오`)로, 질문만 해요체(`~할까요?`)로 쓴다. 질문을 `~하시겠습니까?`로 쓰면 딱딱해서 해요체로 누그러뜨린다. 상태 라벨의 명사형(`없음`)은 허용하고, 종결어미가 없는 라벨은 마침표로 끝내지 않는다.
  - 검사는 커밋 hook(`staged`의 `**/copy.ts`)과 Claude Code PostToolUse hook에서 돈다. hook은 위반을 `decision: "block"`으로 에이전트에게 돌려줘, 쓴 자리에서 고치게 한다.
  - 금지 표현 목록은 작게 유지한다. 모델 세대마다 바뀌는 상투어는 목록 대신 예시로 다룬다. 금지어 목록은 다른 표현으로 옮겨 가거나 낡는다는 사례가 있다. LLM 판정은 게이트로 쓰지 않는다.
- 용어: `Goal`과 `Plan`은 제품 이름이라 영어 그대로 쓰고 "목표", "계획", "플랜"은 쓰지 않는다. `outcome`은 "결과"로 옮긴다(용어집 `goal`, `plan`, `outcome`).
- 모델에 사용자 대신 보내는 메시지(`/plan` 기본 요청, `/skill`·`/recall` 프롬프트 등)는 UI 문구가 아니라서 `prompts.ts`에 따로 모은다. lint는 이 파일을 건너뛰고 copy-check도 읽지 않는다.
- 서버 패키지(`packages/memory-agent/src`)도 같은 규칙을 따른다. ACP 에디터처럼 앱 카탈로그를 거치지 않고 서버 문구를 그대로 보여 주는 화면이 있어, 서버 문구를 앱으로 옮기지 않고 서버 디렉터리마다 `copy.ts`를 둔다. 사람이 읽는 문구(실패 사유, 승인 사유, ACP 도구 제목, OAuth 결과 페이지, 문제 제보 알림)는 `copy.ts`로, 모델이 읽는 문장(제보 근거 지침, digest 라벨, 임베딩 예열 입력)은 바꾸지 않고 `prompts.ts`로 옮긴다. 개선 항목 보고서(`improve/report.ts`)는 화면에도 보이지만 코딩 에이전트에게 넘기는 작업 명세라서 `prompts.ts`에 둔다.
- 남은 결정: 모델 프롬프트를 같은 체계에 넣을지.
- 적용: `apps/agent/app/entry/media`에 먼저 적용했고, 같은 날 앱 전체(`apps/agent/app`, `apps/agent/server`)로 넓혔다. 기존 문구를 카탈로그 13개로 옮기며 해요체 서술은 합니다체로 바꿨다. "계획자"는 용어집에 따라 "Plan 작성자"로 바꿨다.

## 화면 문구는 Lingui 메시지로 쓰고, 문구 정책은 lint/wording 한곳에 둔다 (2026-11-10)

- 계기: 기능 디렉터리마다 둔 `copy.ts` 카탈로그는 문구가 쓰이는 자리에서 떨어져 있고, 중첩 객체·따옴표·화살표 함수 때문에 읽기 어려웠다. 문구 규칙도 `lint/copy`(어디에 두는지), `tools/copy-check`(무엇을 말하는지), `vite.config.ts` overrides(범위와 예외)에 흩어져 있었다.
- 검토: MessageFormat 2.0은 CLDR 47에서 정식이 됐지만 JS 생태계는 참조 구현(`messageformat` v4)과 0.x 파일 형식뿐이고, 문구에 분기·복수형이 없어 이점이 작았다. Lingui(ICU MF1)는 `@lingui/native-tools`(Rust+SWC)로 Babel 없이 매크로를 바꾸고 문구를 추출한다.
- 시험(media): `@lingui/vite-plugin`의 `macroTransform: true`로 개발 서버·운영 빌드·서버 번들(`vp pack`)·SSR·브라우저 테스트가 모두 동작했다. 운영 빌드의 매크로는 ID만 남기므로 한국어만 쓰더라도 `lingui extract`가 만든 `app/locales/ko.po`를 `app/i18n.ts`가 불러와 활성화한다. 네이티브 추출기는 문구와 위치를 함께 주어 Kiwi 검사에 그대로 쓴다.
- 결정:
  - 문구 정책은 `lint/wording/policy.ts` 하나에 둔다(범위, 예외, 문구가 있을 자리, 금지 표현, 용어집, 말투). lint 규칙 `wording/no-raw-korean`, 문구 검사 CLI `lint/wording/check`, 커밋 hook, Claude Code hook이 모두 이 파일을 읽는다. 이름은 카탈로그 형식(`copy.ts`)에 묶이지 않게 `wording`으로 바꿨다.
  - 문구는 Lingui 메시지, 아직 옮기지 않은 `copy.ts`, 모델용 `prompts.ts` 세 곳에만 둔다.
  - Lingui 패키지와 native-tools(1.0 전)는 정확한 버전으로 고정한다.
- 남은 결정: 나머지 `copy.ts`를 Lingui로 옮길지, 서버 패키지(ACP 문구)에도 Lingui를 쓸지. 같은 날 아래 항목에서 정했다.

## 모든 문구를 Lingui로 옮기고, 자리는 공식 도구에, 내용은 Kiwi 검사에 맡긴다 (2026-11-10)

- 계기: 사용자가 Lingui를 전체에 적용하고 공식 skill(`lingui-best-practices`, `lingui-framework-setup`, `enhanced-message-context`, `find-unwrapped-strings`)을 들였다. Lingui를 쓴다고 문구 규칙이 지켜지지는 않으므로, 공식 skill·CLI와 겹치는 자체 안내와 도구는 지우고 이 저장소의 도구는 추출된 문구의 문맥(금지 표현, 용어집, 말투)을 Kiwi로 보는 일에 모으기로 했다.
- 결정:
  - 앱(`apps/agent/app`)과 서버(`apps/agent/server`, `packages/memory-agent/src`)의 `copy.ts`와 `copy-templates.ts`를 모두 지우고 쓰이는 자리의 Lingui 메시지로 옮겼다. 문구는 바꾸지 않았고, 문제 안내의 what과 next는 `problemText`처럼 공백으로 이은 메시지 하나로 쓴다.
  - 앱은 컴파일 타임 매크로(`<Trans>`, `useLingui`의 `t`, 모듈 수준 표는 `msg`)를 쓴다. 서버 코드는 빌드 없이 돌기도 하므로(`node bin/*.ts`, worker, Vitest) 공식 skill이 권하는 런타임 매크로(`@lingui/core/runtime-macro`, 실험 기능)를 쓰고 `memory-agent/i18n` 인스턴스로 푼다. 설명자가 원문을 담아 카탈로그를 싣지 않고 `compileMessage`로 보일 때 컴파일한다. 앱 설정에서 런타임 매크로를 켜면 Vite 플러그인이 memory-agent의 런타임 메시지를 ID만 남기게 바꾸므로 `apps/agent/server/lingui.config.ts`를 따로 둔다.
  - 카탈로그는 앱·`server/`·memory-agent 세 개이고 출처는 줄 번호 없이 적는다(공식 권장, 편집마다 diff가 나지 않게). 빌드는 더 이상 추출하지 않고, 커밋 hook이 각 패키지의 `i18n:check`(`lingui check sync --clean`)로 카탈로그가 소스와 맞는지 본다. 갱신은 `i18n:extract`다.
  - 문구를 메시지 안에 두는 lint는 자체 규칙 `wording/no-raw-korean` 대신 공식 `eslint-plugin-lingui`(권장 규칙과 `no-unlocalized-strings`)를 Oxlint JS 플러그인으로 쓴다. 앱이 한국어만 쓰므로 한글 없는 문자열은 `ignore`(`policy.ts`의 `notWording`)로 뺀다. 자체 규칙과 같은 범위를 잡았고, 권장 규칙이 메시지 안에 템플릿을 넣은 곳 하나를 더 찾았다.
  - `lint/wording/check`는 카탈로그(`.po`)를 공식 파서(`@lingui/format-po`)로 읽어 화면에 나오는 번역(`msgstr`)을 검사한다. Claude Code hook은 추출 전에도 고친 소스의 메시지를 공식 추출기로 읽어 검사한다. `copy.ts` 파서(`oxc-parser`)는 지웠다.
- 후속(같은 날): 사용자 요청으로 문구 내용 검사(Kiwi)를 oxlint 규칙 `wording/content`로 옮겨 에디터와 `vp lint`에서 오류로 보이게 했다. oxlint 규칙은 동기라서 추출과 Kiwi는 worker thread에서 돌리고 규칙은 `Atomics.wait`로 답을 기다린다(eslint-plugin-prettier의 synckit과 같은 방식). 저장소 전체 lint는 약 1초 늘었다. oxlint가 읽지 못하는 `.po` 카탈로그와 Claude hook은 같은 검사 코드를 쓰는 CLI로 남겼다. 카탈로그 검사는 번역을 원문과 다르게 고친 항목만 보고 `.po`의 `msgstr` 줄을 가리킨다(원문은 lint가 소스 줄로 본다). 소스 줄로 맞추려면 출처에 줄 번호를 다시 넣어야 해서 택하지 않았다.
- 남은 일: 모델에 보내는 `prompts.ts`는 이 체계 밖이다. 영어 화면 문구("Oops!")와 개발 스크립트는 검사하지 않는다. memory-agent가 앱에 문자열로 넘기는 표(`runFailureText`, `externalAgentFailureText`, `sourceLabels`)는 모듈을 읽을 때 한 번 푼다. 로케일이 하나라 결과는 같지만, 로케일을 늘리려면 설명자 표로 바꿔야 한다.

## 구체화 중에 쓴 카드는 Plan 승인으로 승인된다 (2026-11-11)

- 계기: 세션 `037aa142`의 Goal은 11-02부터 칸반 보드가 active였다. 11-09에 Goal 모드 구체화(shaping)에서 계획자가 Plan v18의 카드 10장을 쓰자, `approvalFor`가 보드 행이 active인 것만 보고 10장 모두에 새 카드 승인 대기(`approval`)를 달았다. owner가 Plan을 승인해 running이 되어도 승인 대기는 풀리지 않아, 사용자가 S0을 직접 승인한 11-10까지 카드가 하나도 시작되지 않았고 검증자도 돌 차례가 오지 않았다.
- 결정: 새 카드 승인 대기는 승인된 Plan을 돌리는 보드(phase `running`이고 보드가 active)에 계획자가 더한 카드에만 단다. 구체화 중에 쓴 카드는 그 뒤의 Plan 승인(Plan 모드는 사용자, Goal 모드는 owner)이 함께 승인한다. 결정 "승인 단위는 Plan의 변경분"과 같은 뜻이다.
  - Plan을 승인할 때 대기를 푸는 방법은 쓰지 않는다. Goal 모드의 owner 자동 승인이 보드가 돌던 중에 생겨 사용자나 auto 검토를 기다리던 카드까지 풀기 때문이다.
  - 보드 없이 running인 Plan(보드를 시작하지 못한 경우)에 더한 카드는 예전처럼 기다리지 않는다.
- 결정: Plan을 다시 승인할 때 보드가 이미 돌고 있으면, 보드를 새로 시작하지 않고 그 승인의 정책만 `kanban_goals.card_approval`에 기록한다(사용자 승인은 `user`, Goal 모드 owner 승인은 `permission`). 전에는 `startBoard`가 돌고 있는 보드를 건너뛰어, 11-02에 사용자가 시작한 보드가 11-09의 Goal 모드 승인 뒤에도 `user`로 남았다. 그래서 프로젝트 권한 모드가 auto인데도 auto 검토를 거치지 않고 사용자 승인만 기다렸다.
  - 보드를 다시 시작(`start`)하지 않는 것은, 시작이 merge 대상 브랜치를 지금 checkout된 브랜치로 다시 정하기 때문이다.
  - 승인이 없던 run이 끝날 때(보드 없이 실행 중인 이전 Plan을 보드로 옮길 때)는 정책을 바꾸지 않는다.

## 카드 에이전트와 검증자는 읽기 전용 MCP 도구를 받는다 (2026-11-11)

- 계기: 세션 `dcdab4da`의 카드 c2는 `codegraph_explore`로 사용처를 찾으라는 카드였는데, 카드 에이전트는 파일·밖 파일·승인 도구만 받아 MCP 도구가 없었다. 세 번 실패해 교체를 요청했다. 채팅의 일회 서브에이전트는 MCP를 부모 그대로 받지만 카드 에이전트에는 정해진 것이 없었다.
- 결정(사용자): 카드 에이전트, 카드 검증자, Goal·outcome 검증자는 프로젝트의 신뢰된 MCP 서버 중 서버가 읽기 전용이라고 표시한 도구만 받는다. 계획자(shaping·running의 채팅)가 받는 범위와 같다. 호출마다 권한 모드대로 묻는 것도 채팅과 같다.
  - MCP 서버는 메인 프로젝트 폴더에서 돈다. 카드의 worktree에서 다시 띄우지 않으므로 결과는 이 카드의 변경이 없는 메인 checkout 기준이다. 이것을 카드와 검증자의 시스템 프롬프트에 MCP 지침과 함께 적는다.

## 카드 worktree는 의존성을 오프라인으로 설치한 뒤 쓴다 (2026-11-11)

- 계기: 세션 `dcdab4da`의 카드 c3는 vitest를 돌리지 못했다. worktree에는 `node_modules` 같은 git이 무시하는 폴더가 없어서, 카드가 프로젝트의 테스트나 빌드를 돌릴 수 없다. 스킬이 메인 폴더 경로로 `cd`해 우회하면 샌드박스가 메인 폴더 쓰기를 막고(정상), 막지 않아도 카드가 아닌 메인 폴더의 코드를 테스트한다.
- 결정: owner는 카드 worktree와 Goal 검증용 checkout을 새로 만들 때, 루트의 lockfile을 보고 의존성을 설치한다. `pnpm-lock.yaml`이면 `pnpm install --offline --frozen-lockfile --ignore-scripts`, `package-lock.json`이면 `npm ci --offline --ignore-scripts`다. 이미 있는 worktree를 다시 쓸 때는 설치하지 않는다.
  - 오프라인: 로컬 store에 있는 것만 쓰고 네트워크를 쓰지 않는다. lockfile이 고정한 그대로다. web 저장소(1576개 패키지)에서 7.4초가 걸렸고, 그 사본에서 c3의 vitest 4개가 통과했다.
  - `--ignore-scripts`: owner는 샌드박스 밖에서 설치한다. husky의 `prepare` 같은 스크립트가 공유 `.git/config`를 쓰기 때문이다. 스크립트 없이도 위 vitest는 통과했다.
  - 실패(도구 없음, 오류 종료, 5분 초과)는 로그만 남기고 카드는 그대로 시작한다. 카드가 무엇을 돌리지 못했는지 보고한다.
  - 실패 로그에는 설치 출력의 끝부분(stdout·stderr 각각 2,000자)을 남긴다. 처음 넣었을 때는 종료 코드만 남아, 실제 카드 4개에서 exit 1이 난 이유를 로그로 알 수 없었다.
- 개발 환경 보정(2026-11-11): `vp run agent#dev`로 띄운 백엔드는 `vp run`이 넣은 환경을 그대로 물려받았다. PATH 앞에 이 저장소의 `node_modules/.bin`과 이 저장소가 고정한 node·pnpm(12.13.0)이 있었고, 파일 접근 추적 라이브러리(`DYLD_INSERT_LIBRARIES`의 fspy)도 실렸다. 그래서 web 저장소처럼 다른 pnpm(12.3.4)을 고정한 프로젝트에서는 pnpm이 고정 버전을 받으려다 오프라인이라 실패했다. 사용자의 셸에서는 같은 명령이 7.1초에 성공했다. dev 런처(`scripts/dev-environment.ts`)는 백엔드를 띄울 때 `vp run`이 PATH 앞에 붙인 폴더와 추적 변수를 뺀다. 사용자가 PATH에 둔 폴더는 건드리지 않고, `vp run` 밖에서 띄우면 아무것도 바꾸지 않는다. 같은 이유로 스킬과 git 같은 다른 프로젝트 명령도 이제 사용자의 도구를 찾는다.
- pnpm 보정(2026-11-12, 사용자 결정): pnpm은 `pnpm install --prefer-offline --frozen-lockfile --ignore-scripts`로 설치한다. 위 "네트워크를 쓰지 않는다"를 pnpm에 한해 대체한다. npm은 그대로 `--offline`이다.
  - 계기: web 저장소의 카드 S17에서 설치가 `ERR_PNPM_NO_OFFLINE_META`로 실패했다. pnpm 12는 `--frozen-lockfile`이어도 lockfile의 모든 항목(1939개)을 공급망 정책으로 검사한다. 검사에는 패키지 메타데이터가 필요한데, 오프라인에서는 메타데이터 캐시에서만 읽는다. 캐시에는 22개만 있었다. store에 패키지가 모두 있어도 실패한다. 11-11에 성공한 것은 그때 캐시가 차 있었기 때문으로 본다.
  - 같은 lockfile 사본에서 `--config.minimum-release-age=0`을 더해도 GitHub registry 패키지의 메타데이터가 없어 실패했다. `--prefer-offline`은 5.6초에 성공했다. 패키지는 store에서 가져오고, 캐시에 없는 메타데이터만 받는다. 버전은 여전히 lockfile이 고정한다.
- 무시 파일 복사 보정(2026-11-14, 사용자 승인): 설치 뒤에 저장소 맨 위 `.worktreeinclude`(gitignore 문법, Claude Code가 worktree에 쓰는 것과 같은 파일)가 이름 붙인 파일 중 git이 무시하는 것만 사용자 checkout에서 복사한다. 폴더는 파일 하나씩 복사하고, 자격 증명으로 보이는 파일(`isCredentialPath`)은 폴더 안에 있어도 복사하지 않는다. 복사 실패는 설치처럼 로그만 남기고 카드는 그대로 시작한다.
  - 계기: 세션 `cc6157a4`의 Goal은 worktree마다 `--ignore-scripts` 설치로 빠진 turbovec 네이티브 모듈을 다시 빌드했고(라운드당 1~3분, 합계 약 8분), React Router typegen 산출물이 없어 검사가 실패했다.
  - 이 저장소의 `.worktreeinclude`는 `packages/turbovec/memory-turbovec.node`와 `apps/agent/.react-router/`를 적는다. 카드가 Rust 코드를 바꾸면 카드가 다시 빌드한다.

## 실시간 변경 연결이 끊기면 화면 위에 다시 연결하는 중이라고 알린다 (2026-11-11)

- 계기: 화면은 `/api/events` 스트림이 알리는 변경으로만 다시 읽는다(쿼리는 `staleTime` 무한, 재연결 시 다시 읽지 않음). 연결이 끊긴 동안 화면이 조용히 멈춰 있었고 아무 표시가 없었다.
- 결정: 스트림이 `reconnecting`인 동안 서버 재시작 띠와 같은 자리·모양의 띠로 "서버와 연결이 끊겨 다시 연결하는 중입니다"를 보인다(`AppEventsProvider`). 서버 재시작 띠가 떠 있으면 그 띠가 새로고침을 안내하므로 겹쳐 보이지 않는다. 다시 연결되면 기존대로 `ready`의 revision 비교가 놓친 변경을 무효화한다. 처음 연결하는 동안(`connecting`)과 탭을 숨겼다 다시 볼 때는 띠를 띄우지 않는다.

## 채팅이 실패를 알리는 방식을 고친다 (2026-11-11)

- 계기: 사용자 관점 점검에서 보낸 글이 사라지거나, 화면이 빈 채 멈추거나, 영어·코드가 그대로 보이는 곳을 찾았다. 기존 규칙(코드 문구를 보이고 원문은 접힌 "자세히", 2026-10-18)과 옆 기능의 방식을 따랐다.
- 서버가 거절했거나 받지 못한 turn은 입력창에 되돌린다. 글은 입력창이 비어 있을 때, 이미지는 첨부가 비어 있을 때 되돌린다(그사이 새로 쓴 것을 덮지 않는다). 이미지는 올린 첨부를 미리보기로 쓴다. `run_in_progress` 거절은 이 페이지가 아직 모르는 run이 답하는 중이라는 뜻이므로 대기열에 넣는다. BTW 질문도 같다. 답이 시작된 뒤 끊긴 turn은 서버가 받은 것이라 되돌리지 않는다.
- 이미지를 읽지 못하는 모델로 바뀌었는데 첨부가 남아 있으면 보내기를 막고 이유를 보인다.
- 대화를 처음 읽는 요청이 실패하면 빈 화면 대신 "대화를 불러오지 못했습니다"와 다시 시도 버튼을 보인다. 읽는 동안은 로딩 표시를 두고, 읽기 전에는 보내기를 막는다(읽지 않은 대화에 보낸 turn과 답은 화면에 나오지 않는다).
- 세션을 처음 열 때 소유권(lease) 요청이 실패하면 입력창이 이유 없이 잠긴 채 남았다. 곧바로 "이 대화를 쓸 수 있는지 확인하지 못했습니다 / 연결하지 못했습니다. 다시 시도해 주십시오."와 다시 시도 버튼을 입력창 자리에 보이고, lease 갱신과 같은 backoff(2026-10-18)로 다시 요청한다. 그동안 관찰 경로도 켜 두어 서버가 답하면 그 상태로 돌아간다.
- 지난 run 실패 안내(`RunNotice.failed`)도 언제나 코드 문구를 보이고 run의 원문은 접힌 "자세히"에 둔다. 2026-10-24에 남긴 "일반 실패(`run_failed`)는 메시지를 그대로 보인다"를 2026-10-18 사용자 결정에 맞춰 대체한다. 영어 provider 문구(`The provider failed to answer. (HTTP 500)`)가 그대로 보였기 때문이다.
- 서버가 이미 구별하는 모델 호출 실패에 코드를 붙인다: 요청 제한 `provider_rate_limited`, 한도 소진 `provider_quota_exhausted`, 로그인 거절 `provider_auth_failed`, 공급자 오류 `provider_failed`, 연결 실패 `provider_unreachable`. Effect AI 오류 종류와 구독 요청의 HTTP 상태(401·403, 429, 5xx)와 미전송에서 고른다. 사용자가 끊어진 승인을 폐기한 run(`interrupt_continuation_lost`)은 실패가 아니라 "폐기했습니다" 안내로 보인다.
- 중지 버튼은 이 페이지가 답을 읽는 동안만이 아니라, 서버가 이 대화로 하는 일이 있으면 보인다: 이 페이지가 읽지 않는 run, 실행 중인 하위 에이전트, 백그라운드 작업. `/cancel`은 승인 대기 중에도 받는다. 승인을 기다리는 run 자체는 지금처럼 취소하지 않고(2026-09-14, 거부로 답한다) 서버가 하위 에이전트와 백그라운드 작업만 멈춘다.
- 실패·중단·재시작으로 끝난 답변 안내에 "다시 보내기" 버튼을 둔다. 마지막 사용자 turn(글과 이미지)을 보낸 그대로 보내기 경로로 다시 보낸다. 다시 보낼지는 지금처럼 사용자가 정한다(2026-09-14). 도구만 쓰고 끝난 run(`no-answer`)은 이어서 답하라고 써 보내라는 안내라 버튼을 두지 않는다.
- 대기열의 확인 필요·전달 실패·편집 중 표시에 마우스를 올리면 왜 저절로 보내지 않는지 보인다. 대기열 편집·확인·지우기가 거절되거나 실패하면 이유를 입력창 위에 알린다.

## 폴더가 없어진 프로젝트는 목록에서 표시하고 보관을 권한다 (2026-11-11)

- 계기: 사용자의 DB에서 프로젝트 64개 중 47개의 폴더가 없었는데도 아무 표시 없이 고를 수 있었다.
- 결정: `/api/projects` 목록이 프로젝트마다 폴더가 있는지 한 번씩 확인해 `folderMissing`으로 답한다(목록을 읽을 때마다, 동시 8개). 확인하지 못한 폴더는 없다고 표시하지 않는다. 사이드바 프로젝트 선택기는 그 항목에 "폴더 없음"을 붙이고, 고른 프로젝트의 설정과 설정 창 위쪽은 폴더가 없다고 알리며 보관하기를 권한다. 자동으로 보관하거나 지우지는 않는다(폴더를 잠시 뺀 외장 디스크일 수 있다).

## 보드가 Goal 상태를 따르고, 사람이 기다리는 카드를 보드 밖에서도 보인다 (2026-11-11)

- 계기: 사용자 관점 점검에서 Goal을 일시 중지해도 카드가 계속 맡겨지고, 승인·확인을 기다리는 카드가 열린 보드 안에서만 보이는 것을 찾았다.
- 일시 중지한 Goal의 보드는 새 카드를 맡기지 않는다. 이미 돌고 있는 카드는 끝까지 둔다. 중단한 Goal의 보드는 Plan이 닫힐 때처럼 멈춘다.
- 새 Plan이 같은 id로 다시 쓰거나 다시 들여온 카드는 이전 카드의 실패 횟수·재계획·보류 이유를 잇지 않고 새 대화로 시작한다. 이전 브랜치는 바꾼 카드를 다시 맡길 때처럼 쓴다.
- 승인을 기다리는 카드도 판단 대기로 센다(판단 대기 함, 워크플로 막대, 프로젝트 보드의 수). 판단 대기 함에서 카드마다 바로 승인하거나 보드로 연다. Goal 수준 판단(`@goal`)의 카드 보기는 Goal 스케줄을 펼친 보드를 연다.
- Plan 작성자를 깨운 run이 카드를 다시 짜지 않고 끝나면, 남은 카드를 사용자 확인 대기로 보인다(자동으로 다시 깨우지 않는다).
- 결과 검증이 판정 없이 끝나면 이유를 보드에 싣고 다시 확인 버튼을 둔다.
- 접힌 워크플로 막대도 멈추거나 막힌 보드를 보인다. 막힌 카드는 모두 카드 패널에서 다시 대기열에 넣을 수 있다.
- 검증자가 카드를 통과시키지 않고 이유(`Rejected.note`)를 쓰면, 그 이유를 카드의 다음 시도에 "Since your last run" 아래 한 줄로 넘긴다. 보드가 "검증 의견"으로 보이던 같은 말이다. 전에는 다음 시도가 이유를 받지 못하고 "끊겼다"는 안내만 받아 같은 일을 되풀이했다. 이전 시도가 있으면 끊겼는지와 상관없이 "전에 이 카드를 작업했다"고만 알린다.
- 시작할 수 있는 카드 없이 사람·Plan 작성자·결과 확인·병합을 기다리는 카드만 남은 보드는 5초가 아니라 1분마다 다시 본다. 빈 슬롯, 재시도 지연, 작업 중인 카드를 기다리는 카드가 있으면 5초 그대로다.

## 보드가 카드를 옮기는 동안 보낸 Goal 대화 턴은 그때의 revision으로 묶는다 (2026-11-11)

- 계기: 칸반 보드가 도는 Goal에서 "계속"을 누르면 함께 보내는 이어 하기 턴이 "그사이 Goal이나 Plan이 바뀌었습니다"(`workflow_changed`)로 거절됐다. 턴은 요청을 받을 때 최신 revision을 읽고, 모델 준비를 마친 뒤에야 그 revision으로 묶였다. 그 사이 보드가 카드를 옮겨 새 revision을 만들었다(카드 이동도 revision이다). 보드가 바쁠 때 보낸 다른 턴도 같은 거절을 받을 수 있었다.
- 결정: 미리 묶어 두지 않은 새 Goal 턴은 묶기 직전에 최신 revision을 다시 읽어 그것으로 묶는다. Goal 인스턴스가 바뀌었을 때만 거절한다. 읽기와 묶기 사이에 카드가 또 옮겨지면 두 번까지 다시 읽는다. 클라이언트가 미리 묶은 run(예약된 run)은 지금처럼 묶은 revision이 그대로여야 한다.

## 시간이 다 된 코드 스킬 프로그램은 성공으로 기록하지 않는다 (2026-11-11)

- 계기: 셸 도구가 없는데도 코드와 지침 일부가 셸을 전제하고 있어 정리했다. 그 가운데 동작 차이 하나가 있었다. 기억 기록은 sh 스킬이 0이 아닌 상태로 끝나면 실패로 적지만, ts 스킬이나 `run_code` 프로그램이 시간 안에 끝나지 못한 결과(`{ status: "timed_out", logs }`)는 성공으로 적었다. Goal 완료는 성공으로 기록된 결과만 세므로, 끝나지 못한 프로그램이 근거로 잡힐 수 있었다.
- 결정: 그 결과도 실패로 기록한다. 예외를 던진 프로그램은 이미 `{ error }`로 실패였다.

## MCP 도구 분류는 표준 도구 힌트를 따르고 사용자가 도구별로 고친다 (2026-11-11)

- 계기: 읽기 전용 판정이 서버의 `readOnlyHint` 하나뿐이었다. 표시하지 않는 서버가 많아 실제로 읽기만 하는 도구도 Plan 작성자·카드·검증자에게서 빠졌고, 표시가 틀려도 고칠 방법이 없었다. 사용자 결정: 표준이 있으면 표준대로 하고, 사용자가 지정할 수 있게 한다.
- 표준: MCP spec의 `ToolAnnotations` 네 힌트를 그대로 분류로 쓴다. `readOnlyHint`(바꾸지 않음), `destructiveHint`(바꿀 때 지우거나 덮어씀), `idempotentHint`(다시 불러도 더 바뀌지 않음), `openWorldHint`(서버 밖에 닿음). 표준은 이것을 힌트로 정의하고, 믿을 수 없는 서버의 힌트는 믿지 말라고 한다. 처음 제안한 네 단계 분류(로컬 읽기·외부 읽기·되돌릴 수 있는 쓰기·파괴적 쓰기)는 이 네 힌트의 조합과 같아서 따로 만들지 않았다.
- 값은 사용자 값 → 서버 값 → 표준 기본값 순서로 정한다. 표준 기본값은 조심스러운 쪽이다(`readOnly` 아니오, `destructive` 예, `idempotent` 아니오, `openWorld` 예). `destructive`·`idempotent`는 표준대로 읽기 전용이 아닌 도구에만 뜻이 있어, 설정 화면은 읽기 전용 도구에서 이 둘을 묻지 않는다.
- 설정의 MCP 화면에서 연결된 서버의 "도구 n개 분류"를 열면 도구마다 네 힌트를 "서버 표시대로/예/아니오"로 고른다. 사용자가 정한 값은 `mcp_tool_hints`에 도구·힌트마다 저장하고, 신뢰를 거두거나 설정이 바뀌어도 남긴다.
- 쓰는 곳:
  - Plan 작성·실행 중인 보드의 계획자, 카드 에이전트, 검증자는 읽기 전용(위 순서로 정한 `readOnly`) 도구만 받는다.
  - 모델이 받는 도구 설명 끝에 힌트를 평이한 말로 붙인다. 모델과 auto 모드 검토가 같은 정보를 본다.
  - 호출 승인은 그대로다. 분류와 상관없이 ask는 사용자에게, auto는 검토에 묻는다. 클래스별로 승인을 다르게 하는 것과, 로컬 stdio 서버를 샌드박스에서 실행해 강제하는 것(제안 ③)은 하지 않았다.

## Plan 작성자는 카드 에이전트와 검증자가 할 수 있는 일을 알고 카드를 쓴다 (2026-11-11)

- 계기: Plan 작성자는 카드 에이전트와 검증자의 도구를 몰랐다. 그래서 "배포한다", "PR을 연다", "테스트가 통과한다"처럼 둘 다 할 수 없거나 확인할 수 없는 카드를 쓸 수 있었다. 그런 카드는 실패를 반복하다가 재계획이나 사람 판단으로 넘어갔다. 사용자 결정: 애초에 권한이 없는 작업을 만들지 않게 정책으로 막는다.
- `workflow/card-capabilities.ts`가 기준 하나를 둔다.
  - 카드 에이전트와 검증자가 받는 도구 이름 목록. 실제 도구는 이 목록으로 걸러 주므로, 목록에 없는 도구는 받지 못한다.
  - 같은 내용을 Plan 작성자가 읽는 글.
- Plan 작성자(Goal 모드 구체화, Plan 모드 구체화, 실행 중 보드)는 이 글을 받는다.
  - 카드 에이전트는 자기 폴더의 파일을 읽고 쓴다. 셸이 없어서 명령은 코드 스킬로만 실행한다. MCP는 읽기 전용 도구만 쓴다. 바깥 서비스를 바꾸거나 git 상태를 바꾸거나 사용자에게 물을 수 없다.
  - 검증자는 읽기만 하고, 이미 저장된 코드 스킬만 실행한다.
  - 그래서 다른 권한이 필요한 일은 카드에 넣지 않고 Plan의 위험에 "사용자 몫"으로 적는다. 수락 기준은 파일을 읽거나 코드 스킬을 실행해 확인할 수 있게 쓴다. 확인에 필요한 명령을 실행하는 스킬이 없으면, 그 카드에서 스킬을 저장하라고 적는다.
- 카드 에이전트 지침:
  - 읽기 전용 git은 sh 코드 스킬로 실행한다.
  - 확인할 스킬이 없으면 save_code_skill로 저장한 뒤 실행한다. 카드에서 저장한 스킬은 같은 폴더를 보는 검증자도 실행할 수 있다.
  - 검증자 지침: 맞는 스킬이 없는 확인은 "실행하지 않음"으로 보고한다. 검증자는 스킬을 저장할 수 없다.
- 하지 않은 것: 카드마다 필요한 도구를 구조화된 필드로 적게 하고 저장할 때 검사하는 방안. 카드 내용은 자유 글이라 기계로 검사할 수 있는 것은 작성자가 스스로 적은 도구 이름뿐이고, 적지 않은 필요는 걸러지지 않는다. 그래서 작성 시점의 안내로 막는다.

## 모든 도구의 경로는 한 정책으로 읽고, 카드에서는 사용자 폴더 경로를 카드 worktree로 옮긴다 (2026-11-11)

- 계기: 칸반 카드의 sh 스킬이 `cd /Users/.../port-console`(메인 프로젝트의 절대 경로)로 시작했다. 카드는 따로 만든 git worktree(`~/.context-generactive-agent-worktrees/<goal>/<card>`)에서 도므로 스크립트가 카드 폴더를 벗어났다. 샌드박스가 쓰기를 막았고, 막지 않았어도 카드가 아닌 메인 폴더의 코드를 테스트했을 것이다. 경로 규칙도 도구마다 달랐다. 파일 도구는 프로젝트 안이어도 절대 경로를 모두 거부했고, 밖 파일 도구는 프로젝트 안을 `inside_project`로 거부해서, 프로젝트 안 절대 경로는 어느 도구로도 쓸 수 없었다. `run_skill`의 작업 디렉터리와 샌드박스 쓰기 목록도 각자 규칙을 가졌다.
- 결정(사용자): 경로 검사는 한 모듈(`packages/memory-agent/src/files/path-policy.ts`)이 정하고 모든 도구가 그것을 묻는다. 경로가 놓인 곳은 셋이다.
  - root 안: 상대 경로, 또는 run의 root 아래 절대 경로. 절대 경로는 root 기준 상대 경로로 바꾼 뒤 기존 프로젝트 규칙(`..`·링크·`.git`·credential 거부, 링크의 실제 경로 안내)을 그대로 거친다.
  - 옮긴 경로: 칸반 카드에서 사용자 프로젝트 폴더(카드 worktree가 복사한 원래 폴더, `ToolFence.userRoot`) 아래 절대 경로. 카드 worktree의 같은 상대 위치로 읽고, 도구 결과에 `pathMapped` 문장을 붙여 모델에게 알린다.
  - 밖: 그 밖의 절대 경로. `..`로 root를 벗어난 경로도 여기다.
- 비교는 실제 경로와 dev+inode로 한다. macOS `/tmp`→`/private/tmp`(88d331b0에서 고친 문제)나 링크된 상위 폴더, 대소문자 차이도 같은 곳으로 본다.

| 도구                                                    | root 안                                                   | 옮긴 경로(카드)                      | 밖                                                |
| ------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------ | ------------------------------------------------- |
| 파일 도구(`list_files`·`search_files`·`read_file`·쓰기) | 받음. 결과의 `path`는 상대 경로                           | 카드 worktree에서 받음, `pathMapped` | `outside_project`로 거부                          |
| 밖 파일 도구(`*_outside_file`·`list_outside_files`)     | `inside_project`로 거부, `Project path: <상대 경로>` 안내 | 같음                                 | 받음(credential·저장소 루트·카드 fence 규칙 유지) |
| `run_skill`의 `workdir`                                 | 받음                                                      | 카드 worktree에서 받음, `pathMapped` | 임시 폴더 아래만 받음, 아니면 `outside_project`   |
| sh 스킬 샌드박스 쓰기 목록                              | run의 root(카드는 카드 worktree)의 실제 경로              | 사용자 폴더는 쓰기 목록에 없음       | 임시 폴더의 실제 경로와 캐시만                    |
| `save_code_skill`(sh script, ts code)                   | 절대 경로로 적으면 `absolute_path`로 거부                 | 사용자 폴더를 적어도 거부            | 검사하지 않음                                     |

- 프로그램 속 경로는 실행 때 정책으로 바꿀 수 없다. 그래서 저장할 때 run의 root(카드에서는 사용자 프로젝트 폴더도)를 절대 경로로 적은 프로그램을 거부하고, 작업 디렉터리 기준 상대 경로를 쓰라고 알린다. 그대로 적은 경로, 실제 경로, 홈 아래면 `~/…`·`$HOME/…`·`${HOME}/…`를 경로 전체이거나 `/`가 이어질 때만 찾는다(`/work/app`은 `/work/app-old`에서 찾지 않는다). ts 스킬도 같다. 카드에서 저장한 ts 스킬이 카드 worktree 경로를 적으면 merge 뒤 없는 경로를 가리키기 때문이다.
- 이미 저장된 스킬은 고치지 않는다. 카드에서 sh 스크립트가 사용자 프로젝트 폴더를 절대 경로로 적고 있으면 그대로 실행하되 결과에 `pathWarning`을 붙여 상대 경로로 다시 저장하게 한다. ts 스킬은 도구 호출의 경로가 이 정책으로 옮겨지므로 경고하지 않는다. 2026-11-11 기준 등록 프로젝트 74개에 저장된 스크립트 79개 중 15개(모두 한 프로젝트)가 자기 프로젝트 폴더를 절대 경로로 적고 있다. 이 스킬은 그대로 두고, 다시 저장할 때 새 규칙을 따른다.
- MCP의 `roots`는 이 정책에서 다루지 않는다(따로 정한다).
- 대체하는 결정:
  - "칸반 카드 실행기와 큐 저장소 구현 경계"(2026-10-18)의 카드 도구 루트 항목 중, 사용자 작업 트리 아래 경로를 `outside_tool_root`로 거부하던 부분. 이제 사용자 프로젝트 폴더 아래는 옮긴 경로이고, 밖 파일 도구는 `inside_project`로 거부한다. 다른 worktree, 저장소 top, worktree base는 그대로 `outside_tool_root`다.
  - "셸 스킬 샌드박스"(#22, 2026-10-14) 정책의 쓰기 항목: 쓰기 목록의 프로젝트와 임시 폴더는 이 정책이 정한 실제 경로다. `.agents/skills` 쓰기 금지도 실제 경로로 넘긴다.
  - `run_skill`의 `workdir`가 프로젝트 상대 경로나 `/tmp`·임시 폴더 아래 절대 경로만 받던 규칙.
  - 파일 도구가 절대 경로를 모두 `invalid_path`로 거부하던 규칙.

## 로컬 모델을 내려받는 동안 무엇을 얼마나 받는지 보인다 (2026-11-11)

- 계기: 처음 시작한 Goal 턴이 약 2분 30초 동안 "생각하는 중…"만 보였다. 기억 검색이 임베딩 모델(약 575MB)을 내려받기를 기다렸는데, 사용자는 왜 기다리는지 알 수 없었다. 다운로드는 설정의 임베딩 페이지에서만 보였고, 크기도 파일을 받기 시작할 때마다 늘었다(토크나이저 32MB 다음에 모델 540MB).
- 다운로드 크기는 받기 전에 정한다. 모델 worker가 불러오기 전에 캐시에 없는 파일과 크기를 읽는다(transformers.js `ModelRegistry`). 그래서 첫 표시부터 전체 크기가 맞다. 크기를 읽지 못하면(네트워크가 끊긴 때 등) "내려받을 크기를 확인하는 중"으로 보인다.
- 앱이 내려받는 모든 모델을 서버의 다운로드 목록 하나로 보인다: 임베딩 모델, 검색 결과 정렬 모델(reranker), 설정의 WebGPU 확인이 받는 GPU 확인용 임베딩 모델. 목록은 `GET /api/settings/model-downloads`로 읽고, 바뀔 때마다 global `downloads` 이벤트로 다시 읽는다(폴링 없음).
- 표시 자리와 문구:
  - 사이드바 아래(계정 전환 위)와 설정의 임베딩 페이지: 모델마다 "임베딩 모델 내려받는 중", 진행 막대, "115MB / 575MB (20%) · 남은 시간 약 3분". 파일을 다 받으면 "다 내려받아 불러오는 중", 불러오기가 끝나면 사라진다. 받는 것이 없으면 아무것도 그리지 않는다.
  - 답을 기다리는 턴: "생각하는 중…" 아래에 "기억을 찾는 임베딩 모델을 내려받는 중이라 답이 늦어질 수 있습니다: 115MB / 575MB (20%) · 남은 시간 약 3분"과 진행 막대, 다 받은 뒤에는 "기억을 찾는 임베딩 모델을 불러오는 중이라 답이 늦어질 수 있습니다." 턴은 임베딩 모델만 기다리므로 reranker와 GPU 확인용 다운로드는 여기에 보이지 않는다.
- 남은 시간은 크기를 안 첫 보고부터의 평균 속도로 계산하고, 5초가 지나기 전에는 보이지 않는다. 1분이 안 남으면 "1분 이내", 한 시간을 넘으면 "약 1시간 36분"처럼 보인다.
- 실패: 다 받기 전에 불러오기가 실패하면(크기를 몰랐던 때 포함) "임베딩 모델을 내려받지 못했습니다. 네트워크를 확인한 뒤 다시 시도해 주십시오."와 '다시 시도' 버튼(`LoadFailed`)을 같은 자리에 보인다. 실패 표시는 다음 시도가 진행을 보고하거나 불러오기가 끝날 때까지 남는다. 파일을 다 받은 뒤의 불러오기 실패(WebGPU 없음 등)는 다운로드 실패로 보이지 않는다.
- '다시 시도'는 그 모델을 다시 불러온다: 임베딩 모델은 시작할 때처럼 적재와 backfill, reranker는 다시 적재(2026-11-06의 "다시 시작할 때까지 끈다"에 이 경로를 더한다), GPU 확인은 확인을 다시 돈다. 실패한 다운로드가 없으면 아무것도 하지 않는다.

## 어느 카드도 적지 않은 outcome은 카드가 모두 끝나면 Plan 전체의 일로 판정한다 (2026-11-11)

- 계기: outcome에 id가 생기기 전에 저장된 Goal 5개는 카드가 맡은 outcome이 비어 있다. outcome 판정은 "그 outcome을 맡은 카드가 모두 끝났을 때" 돌기 때문에, 이런 outcome은 판정이 돌지 않았다. 보드는 "맡은 카드 없음"을 보고 Plan 작성자를 깨웠지만, 일은 이미 끝났고 검증용 카드는 만들지 않는 규칙이라 작성자는 다섯 번 깨어난 뒤 멈췄다(세션 614cf1e5: 카드 8장 끝, outcome 7개 모두 맡은 카드 없음).
- 결정: 어느 카드도 적지 않은 outcome은 Plan의 카드가 모두 끝나면 Plan 전체가 맡은 것으로 본다. 검증자는 "이 outcome을 적은 카드가 없으니 모든 카드의 일로 판정하라"는 안내와 함께 모든 카드를 받는다. 충족이면 Goal이 완료된다. 미충족이면 검증자가 남긴 이유와 함께 Plan 작성자가 카드를 더한다. 카드가 남아 있는 동안에는 지금처럼 Plan 작성자를 깨워 카드를 주게 한다.
- 고르지 않은 것: 끝난 카드의 outcome만 고치게 허용하는 방안은 "끝난 카드는 고치지 않는다"는 결정과, 검증용 카드를 만드는 방안은 "Plan 작성자는 검증 카드를 만들지 않는다"는 규칙과 부딪힌다. 작성자가 outcome 하나를 빠뜨린 새 Goal도 같은 길로 풀린다.

## 실시간 변경 연결이 끊기면 앱이 스스로 다시 열고, 30초 넘게 닿지 않으면 그렇다고 알린다 (2026-11-11)

- 계기: 네이티브 `EventSource`는 네트워크가 끊겼을 때만 스스로 다시 연결한다. HTTP 오류 응답을 받으면 영영 그만둔다(`readyState === CLOSED`). 백엔드가 내려가 dev proxy가 502를 답하거나 서버가 오류 상태를 돌려주면 이렇게 됐다. 그러면 띠는 "서버와 연결이 끊겨 다시 연결하는 중입니다"와 spinner를 계속 보였지만, 탭을 숨겼다 다시 보거나 새로고침하기 전에는 아무것도 다시 연결하지 않았다.
- 결정(사용자):
  - 스트림이 끊기면 앱이 새 스트림을 연다. 간격은 1, 2, 5, 10초, 그 뒤로는 30초마다다. 기다리는 동안 window `online`이 오거나 탭이 다시 보이면 곧바로 시도한다.
  - 30초 동안 연결하지 못하면 띠의 문구를 "서버에 연결할 수 없습니다. 앱이 실행 중인지 확인해 주십시오."로 바꾸고 spinner를 멈춘다. 옆에 "다음 시도 n초 뒤"와 "지금 다시 연결" 버튼(`outline`)을 둔다. 시도하는 동안에는 남은 시간 대신 "다시 연결하는 중…"을 보인다.
  - 다시 연결되면 지금처럼 `ready`의 revision 비교가 놓친 변경을 다시 읽는다. 서버 재시작 띠가 떠 있으면 그 띠가 앞선다.
- 구현:
  - 다시 연결은 브라우저의 재시도 대신 앱이 모두 맡는다. `error`가 오면 source를 닫고 위 간격으로 새 source를 연다. 브라우저 재시도와 섞으면 HTTP 오류 때와 네트워크 끊김 때 동작이 달라지고, 띠가 다음 시도 시각을 정직하게 말할 수 없다.
  - 열렸던 스트림이 끊기면 간격을 1초부터 다시 센다. 30초는 처음 끊긴 때부터 센다.
  - 탭이 숨은 동안은 시도하지 않는다. 다시 보이면 곧바로 시도하고, 끊긴 시각은 이어서 센다. 연결된 채 숨겼다 보인 탭은 지금처럼 띠 없이 다시 연다(`connecting`).
  - 연결 상태는 이름 붙은 union `EventConnection`(`connecting`·`live`·`reconnecting`·`unreachable`)이다. `unreachable`은 다음 시도(`waiting`: 남은 초와 `reconnectNow`, `trying`)를 갖는다. 상태는 `appEvents` Effect 안에서만 바뀐다.

## 해석하지 못한 발언은 모델이 다시 답하면 다시 해석한다 (2026-11-11)

- 계기: llm-interpret는 발언 묶음마다 가장 싼 모델을 부르고, 세 번 실패한 작업은 `failed`로 남겨 다시 시도하지 않았다. 실제 DB에서 `model_call_failed`(프로바이더 실패나 90초 시간 초과)가 10-21부터 하루 15–38건씩 꾸준히 쌓여 398건, `unreadable_answer`가 651건(대부분 10-04·05와 10-20의 몰림, 08d8b6d9 뒤로는 거의 없음)이었다. 실패한 발언에는 정정·주제 연결이 없어서, 기억 검색이 정정 없이 옛 내용을 보일 수 있었다. 어디에도 보이지 않았다.
- 결정(사용자): 모델 호출 실패는 일시적인 것으로 본다. 모델 호출이 실패해 `failed`가 된 작업은, 뒤의 해석 모델 호출이 답을 받으면 다시 대기열에 넣는다. 다시 넣을 때마다 한 번만 더 시도하고(시도 수는 그대로라 한 번 더 실패하면 다시 `failed`), 이렇게 다시 넣는 것은 작업마다 3번까지다(`interpret_jobs.automatic_retries`). 늘 시간을 넘기는 묶음도 시도는 최대 6번에서 멈춘다.
- 답을 읽지 못한 실패(`unreadable_answer`, `missing_from_answer`)는 같은 입력에 같은 답이 올 수 있으므로 자동으로 다시 넣지 않는다.
- 이 버전 전에 실패한 작업(약 1,050건)은 자동으로 다시 넣지 않는다. 마이그레이션이 `automatic_retries`를 다 쓴 것으로 적는다.
- 표시(사용자): 채팅에는 보이지 않는다. 설정의 기억 그룹, 임베딩 페이지(기억 그래프 정리 아래)에서 실패한 발언이 남아 있을 때만 "해석하지 못한 발언 n개", 이유("모델이 주제와 정정 관계를 붙이지 못한 발언입니다. 그래서 기억 검색이 이미 정정된 옛 내용을 그대로 보일 수 있습니다…"), '다시 시도' 버튼을 보인다. 수는 `GET /api/settings/interpretation`(`{failed}`)으로 읽고, 해석 실행이 배치를 하나라도 돌았거나 다시 시도했을 때 global `interpretation` 이벤트로 다시 읽는다(폴링 없음).
- '다시 시도'(`POST /api/settings/interpretation/retry`)는 실패한 발언을 모두(이유와 상관없이, 이전 버전의 실패 포함) 대기열에 다시 넣고 시도 수와 자동 재시도 수를 0으로 되돌린다. 해석은 지금처럼 답변이 끝난 뒤 실행마다 최대 5배치(40발언)씩, 가장 최근 대화부터 한다. 이전 실패 약 1,050건을 다시 넣으면 모델 호출이 약 130번(8발언씩) 더 들고, 답변 27번쯤에 걸쳐 처리된다.
- 답 형식(구조화 출력)은 이번에 바꾸지 않는다. 프로바이더 계층의 `streamText`가 `responseFormat: json`을 세 경로(Anthropic 구독, OpenAI 구독, OpenAI 호환) 모두에서 거부하고, 각 요청 본문에 스키마를 싣는 일은 프로바이더마다 따로 해야 하기 때문이다. `unreadable_answer`는 08d8b6d9 뒤로 거의 생기지 않는다.

## 같은 경로를 다른 표기로 적었다는 이유만으로 사용자에게 보이는 것이 없게 한다 (2026-11-11)

- 계기(사용자): "사용자의 이야기에서 헷갈릴 수 있으면 고쳐야 한다. 모든 사용자가 IT 배경이 있는 것은 아니다." 모델이 같은 경로를 다른 표기로 적기만 해도 사용자에게 무언가가 보였다.
  - 밖 파일 도구에 프로젝트 안 경로: 읽기(`list/read/search_outside_file`)는 채팅에 "프로젝트 밖 파일 읽기" 같은 줄이 "실패"로 남고, 모델이 `read_file`로 다시 불러 줄이 하나 더 생겼다. 쓰기·삭제는 그 전에 "프로젝트 밖 파일을 쓸까요?" 승인 창이 프로젝트 안 경로를 보여 주며 떴고(`auto` 모드는 권한 검토, 카드·서브에이전트는 부모 페이지로 넘어온 승인 창), 승인해도 `inside_project`로 실패했다. 모델은 승인 없이 도는 `write_file`로 다시 했다.
  - 프로젝트 폴더를 절대 경로로 적은 스킬 저장: "셸 스킬 …을(를) 저장할까요?" 승인 창을 승인한 뒤에야 `absolute_path`로 실패했고, 모델이 고쳐 다시 저장하면 승인 창이 또 떴다.
  - 카드에서 사용자 폴더를 적은 저장된 sh 스킬: "코드 스킬 실행" 줄이 메인 폴더를 읽거나, 샌드박스가 쓰기를 막아 실패했다(stderr의 `<sandbox_violations>`). 결과의 `pathWarning`이 다시 저장하라고 해서, 이미 승인한 스킬의 승인 창이 다시 떴다. 2026-11-11 기준 한 프로젝트에 이런 스킬이 15개 있다.
- 결정: 그 경로가 가리키는 곳에서 그 일을 하는 도구의 규칙대로 돌리고, 결과에만 모델이 읽을 문장을 붙인다. 사용자에게는 표기가 달랐다는 것이 보이지 않는다.
  - 루프: 도구가 호출마다 `CallPlan`을 정한다(`tools/run-tool.ts`). `AsGiven`은 지금처럼, `Ungated`는 승인 없는 도구가 하는 일만 하는 인수로 승인·권한 검토·relay 없이, `Rewritten`은 바꾼 인수로 돌고 승인 창과 권한 검토가 바꾼 인수를 본다. 저장된 assistant 메시지의 인수는 모델이 쓴 그대로다.
  - 밖 파일 도구에 프로젝트 안 경로(상대 경로, 프로젝트 안 절대 경로, 카드에서는 사용자 프로젝트 폴더 아래 절대 경로): `list_files`·`read_file`·`search_files`·`write_file`·`delete_file`로 돈다. 파일 하나의 검색은 그 파일만 프로젝트 규칙으로 찾는다. 결과에 `insideProject` 문장이 붙는다. 쓰기·삭제는 `plan`이 경로를 프로젝트 상대 경로로 바꾼 `Ungated` 호출이라 파일 도구처럼 묻지 않는다.
  - 스킬 저장: 프로젝트 폴더를 절대 경로로 적어도 거부하지 않는다. 카드 밖에서는 run의 root가 사용자 프로젝트 폴더라 적은 그대로 저장한다. 카드에서는 카드 worktree를 적은 곳을 사용자 프로젝트 폴더로 바꿔 저장하고, 이 바꾸기를 `Rewritten`으로 승인 전에 해서 승인 창이 저장될 프로그램을 보인다. 결과의 `pathNote`가 모델에게 알린다.
  - 저장된 sh 스킬을 카드에서 실행: 승인 확인은 저장된 텍스트의 sha256으로 그대로 하고, 그 텍스트에서 사용자 프로젝트 폴더를 적은 곳만 카드 worktree 경로로 바꿔 실행한다. 결과의 `pathMapped`가 알린다. 파일 도구가 같은 경로를 카드 worktree로 읽는 규칙(위 2026-11-11 결정)과 같다.
  - 사용자 폴더에만 있는 파일(추가, 사용자가 고른 안): 카드 worktree는 git이 추적하는 파일만 받는다. `.env`는 없고, `node_modules`는 오프라인 설치가 됐을 때만 있다. 그래서 사용자 프로젝트의 `env-keys-list`(`application/port-console/.env`)와 `pas-schema-*`(`node_modules/.pnpm/…`)가 카드에서 없는 파일을 읽었다. 이제 카드에서 사용자 프로젝트 폴더 아래 경로가 사용자 폴더에는 있고 카드 worktree에는 없으면, 읽을 때는 사용자 폴더에서 읽는다. 카드 worktree에 있는 파일과 새 파일은 지금처럼 카드 worktree로 옮긴다. 카드에서 사용자 폴더로 쓰는 일은 없다: 카드 fence와 샌드박스 쓰기 목록은 그대로다.
    - sh 스킬: 경로가 나오는 곳마다 따로 정한다(`mapUserFolderMentions`). 경로는 패턴(`*`·`?`·`[`)이나 변수(`$`)가 든 첫 마디 앞까지만 본다. `node_modules/.pnpm/pkg@*/…`는 `node_modules/.pnpm`으로 본다. 셸 기본값 `${1:-/경로}`도 경로로 찾는다. 결과의 `pathMapped`가 사용자 폴더에서 읽은 경로를 적는다. 샌드박스는 홈의 자격 증명 저장소와 앱 저장소만 읽기를 막으므로 이 읽기는 된다.
    - 파일 도구: `read_file`(과 그리로 도는 `read_outside_file`, 파일 하나의 `search_outside_file`)이 같은 규칙을 따른다(`resolveReadPath`). `list_files`·`search_files`는 run의 root에서 목록을 만들고 `.gitignore`를 따르므로 그대로다. 쓰기·고치기·지우기는 늘 카드 worktree로 간다.
    - credential 규칙은 그대로다. 파일 도구는 `.env`를 어느 폴더에서도 읽지 않는다. `.env`를 읽도록 승인된 sh 스킬은 승인된 대로 사용자 폴더의 `.env`를 읽는다.
    - 판정은 두 폴더에 그 경로가 있는지로 한다. git에 묻지 않는다. 그래서 카드에서 지운 추적 파일을 사용자 폴더의 절대 경로로 읽으면 사용자 폴더의 것을 읽는다. 모델은 보통 상대 경로를 쓰고, 상대 경로는 늘 카드 worktree로 읽는다.
- 지키는 것:
  - 안전: 밖 도구가 프로젝트 안에서 하는 일은 파일 도구의 규칙(`.gitignore`, 링크·`.git`·credential 거부, 저장소 루트, 카드 fence)을 그대로 거친다. 쓰기는 파일 도구보다 느슨하지 않고, `Ungated` 호출은 상대 경로로 돌아서 그 사이 경로가 바뀌어도 프로젝트 밖에 쓰지 못한다. 샌드박스 쓰기 목록은 바뀌지 않는다.
  - 승인의 뜻: 바꾼 프로그램은 승인 창에 바꾼 그대로 보이고, 그 텍스트가 저장·해시된다. 승인 뒤 재개된 run은 `plan`을 다시 계산하지만, 사용자가 본 인수(승인 interrupt의 `metadata.input`이나 사용자가 고친 인수, 권한 검토의 `arguments`)로만 돌린다. 둘 다 이미 pending interrupt에 저장돼 있다. 다시 계산한 인수가 다르면(그 사이 폴더의 실제 경로가 바뀌었거나 경로 정책이 이제 거부하면) 다른 것을 돌리지 않고, 모델에게 "사용자가 답한 뒤 인수가 달라져 돌지 않았다"는 결과를 준다. 거절한 검토는 거절로 남는다. 카드에서 실행할 때 바꾸는 것은 사용자 프로젝트 폴더를 적은 곳뿐이고, 바뀐 경로는 그 run이 일하는 카드 worktree다. 경로가 셸·JavaScript 문자열에 그대로 들어갈 수 없으면(공백·따옴표·셸 문자, `isPlainPath`) 바꾸지 않는다: 저장은 예전처럼 `absolute_path`로 거부하고, 실행은 그대로 하며 `pathWarning`을 붙인다. 카드 worktree 경로는 uuid로 만들어 늘 바꿀 수 있다.
- 하지 않은 것: 저장할 때 프로젝트 폴더를 상대 경로나 실행기가 넣는 변수(`$PROJECT_ROOT` 같은)로 바꾸는 방안. 상대 경로는 `run_skill`의 `workdir`가 호출마다 달라 뜻이 정해지지 않는다. 변수는 작은따옴표·heredoc 안에서 펼쳐지지 않아, 바꾸려면 셸 문법을 읽어야 한다. 절대 경로끼리 바꾸는 것은 따옴표와 상관없이 뜻이 같다.
- 대체하는 결정: "모든 도구의 경로는 한 정책으로 읽고, 카드에서는 사용자 폴더 경로를 카드 worktree로 옮긴다"(2026-11-11)의 다음 부분.
  - 표의 밖 파일 도구 행: root 안과 옮긴 경로를 `inside_project`로 거부하던 것. 이제 파일 도구로 돈다. 밖 도구의 경로 해석에 닿은 프로젝트 안 경로(승인 뒤 경로가 바뀐 경우)만 `inside_project`로 거부한다.
  - 표의 `save_code_skill` 행과 "저장할 때 run의 root를 절대 경로로 적은 프로그램을 거부한다"는 항목.
  - "이미 저장된 스킬은 고치지 않는다 … 그대로 실행하되 `pathWarning`을 붙여 다시 저장하게 한다"는 항목. 스킬 파일은 여전히 고치지 않지만, 카드에서는 경로를 바꿔 실행한다.

## 카드 worktree는 그 앱의 저장소 폴더 옆에 둔다 (2026-11-11)

- 계기: 카드 worktree 폴더가 저장소 폴더와 상관없이 늘 `~/.context-generactive-agent-worktrees`였다. 턴 시작 지연을 재려고 저장소 복사본(`--storage`)으로 띄운 별도 앱이 복사된 Goal의 보드를 다시 켜자, 그 카드 실행 4개가 사용자의 실제 카드 worktree에서 약 25초 돌았다. 바뀐 파일은 없었지만, 저장소를 나눈 앱이 다른 앱의 작업 폴더를 쓸 수 있었다. `kanbanWorktreesBase`를 주지 않은 테스트도 같은 폴더를 썼다.
- 결정: 카드 worktree는 저장소 폴더 옆 `<저장소 폴더>-worktrees`에 둔다. 기본 저장소 `~/.context-generactive-agent`이면 지금과 같은 `~/.context-generactive-agent-worktrees`라 옮길 것이 없다. 저장소 폴더 안은 credential 폴더라 쓰지 않는다는 기존 이유는 그대로다.

## 턴 시작에서 모델 호출까지 기다리지 않아도 되는 것을 줄인다 (2026-11-11)

- 계기: 차가운 첫 턴이 모델을 부르기 전에 임베딩 모델 적재, 작업 규칙 벡터 임베딩, MCP 발견을 차례로 기다렸다. 실패한 MCP 서버는 턴마다 연결 한도(20초)까지 다시 시도됐다.
- 결정:
  - 앱이 시작할 때 모델 적재 뒤, backfill 전에 내장 작업 규칙과 builtin·global 스킬의 규칙 벡터를 백그라운드에서 만든다(`EmbeddingSetup` → `Skills.shared` → `WorkflowRules.prepare`). 시작을 막지 않고, 그 전에 온 턴은 예전처럼 기다린다. 프로젝트 스킬의 규칙은 예전처럼 그 프로젝트의 첫 턴이 임베딩한다.
  - `AgentChat.start`는 MCP 발견, Kagi·메모리 도구, 스킬·위임 → run 맥락을 함께 준비한다. 맥락 안에서도 규칙 해석, 작업 공간 안내, Goal·보드 상태, 리포트 증거를 함께 읽고, 부모 알림을 가져가는 일은 그 뒤에 한다. 결과와 프롬프트 순서는 그대로다.
  - 임베딩 worker는 `interactive` 요청(질문, 턴의 규칙 벡터)을 기다리던 `background` 요청(backfill 배치·chunk)보다 먼저 받는다. 이미 도는 배치 하나는 끝까지 돈다. backfill은 질문이 없을 때 이어서 돈다.
  - 시작에 실패한 MCP 서버는 같은 설정인 동안 run이 바로 다시 시작하지 않는다. 연속 실패마다 30초에서 두 배씩, 최대 10분을 기다린다. 설정 화면의 "다시 시작", 로그인·로그아웃은 기다리지 않는다. 설정 화면의 상태 표시는 그대로다.
- 근거(격리 앱, 저장소 복사본, 가짜 OpenAI 호환 모델 서버, 턴 POST부터 모델 요청 도착까지, load 60–200):
  - plan 모드 첫 턴(backfill 400개 대기): 원래 8.0–8.7초 → 최종 3.6초. 규칙 벡터 임베딩 4.97–5.7초 → 3.05초(남은 것은 이 프로젝트 스킬 53개의 규칙)이고, 이제 MCP 발견과 겹친다. 질문 임베딩 0.71–0.82초 → 0.04–0.13초.
  - 응답하지 않는 MCP 서버가 있을 때 턴마다 20.4–20.9초 → 첫 턴 4.8초(다른 서버의 첫 연결), 다음 턴 0.24초.
  - 일반 채팅 첫 턴은 외부 MCP 서버의 첫 연결 시간(0.8–7초, 네트워크에 따라 다름)이 정한다.

## 카드가 Goal 브랜치와 충돌하면 그 카드가 자기 worktree에서 merge를 푼다 (2026-11-11)

- 계기: 충돌한 카드를 해결 카드(`Resolve conflicts: …`)로 바꾸면, 해결 카드는 원래 카드의 변경을 현재 Goal 브랜치 위에 처음부터 다시 적용했다. 그동안 다른 카드가 같은 파일(여러 카드가 함께 고치는 테스트 파일 등)로 Goal 브랜치를 옮기면 해결 카드가 다시 충돌했고, 그때마다 바로 `human_decision`으로 갔다. git 충돌을 푸는 일은 카드 에이전트가 할 수 있는데 사람을 불렀다.
- 결정:
  - `syncWithGoal`은 충돌한 merge를 abort하지 않고 카드 worktree에 남긴 채(충돌 표시, `MERGE_HEAD`) 파일 목록과 함께 실패한다. 충돌이 아닌 merge 실패만 abort한다.
  - 오케스트레이터는 충돌한 카드를 다른 카드로 바꾸지 않는다. 같은 카드를 verify에서 ready로 돌리고, 다음 시도에 충돌 파일과 할 일(양쪽 변경을 살려 충돌 표시를 풀 것, 커밋·abort는 하지 않을 것)을 메모로 준다. 시도가 끝나면 owner가 하던 대로 `commitWork`로 커밋하므로 merge commit이 되고, 카드는 다시 verify·통합한다.
  - `commitWork`는 merge가 충돌시킨 파일에 충돌 표시(`<<<<<<< `·`>>>>>>> ` 줄)가 남아 있으면 커밋하지 않고 `ConflictUnresolved`로 실패한다. 시도 실패라 실패 사다리를 오르고, 다음 시도는 남은 충돌을 풀라는 메모를 받는다. 진행 중인 merge는 결과가 HEAD와 같아도 merge로 커밋한다.
  - 카드가 연달아 3번(`conflictRoundsBeforePerson`, Goal 브랜치가 계속 움직일 때 다시 verify하는 횟수와 같다) 충돌을 풀러 갔는데 또 충돌하면 지금처럼 `IntegrationConflict`로 사람에게 묻는다. merge는 worktree에 남아 있어 사람이 그 자리에서 풀 수 있다. "직접 해결함"은 owner가 사람의 해결을 merge로 커밋하고 다시 검증한다(충돌 표시가 남았으면 시도 실패로 카드에 돌아간다). "카드 다시 작업"은 남은 merge를 풀거나 변경을 다시 적용하라는 메모를 준다. 사람이 답하거나 카드가 Goal 브랜치에 들어가면 횟수는 0으로 돌아간다.
  - 횟수는 `kanban_cards.conflict_rounds`에 둔다. 해결 카드가 없어졌으므로 `resolution_of` 열과 `CardWorkspace.earlierWork`를 지운다. 이미 보드에 있는 해결 카드는 보통 카드로 남는다.
- 범위: Goal 브랜치를 사용자 브랜치에 merge하다 생긴 충돌(`MergeConflict`)은 사용자 브랜치를 건드리는 일이라 그대로 사람에게 묻는다.
- 대체하는 결정: "칸반 실행"(2026-10-18)의 "sync 충돌이면 그 카드를 해결 카드로 대체한다 … 해결 카드가 다시 충돌하면 `human_decision`이다", squash 통합 항목의 "merge 충돌은 abort하고 파일 목록과 함께 실패한다", human_decision 연결 항목의 "해결 카드의 재충돌은 `IntegrationConflict`", 그리고 해결 카드 제목(`Resolve conflicts:`)과 `earlierWork`에 관한 항목.

## 새 카드 승인은 보드를 누가 시작했는지가 아니라 프로젝트 권한 모드가 정한다 (2026-11-12)

- 계기: 프로젝트 `/Users/creejee/work/web`은 권한 모드가 full인데, 세션 `037aa142`의 보드는 11-02에 사용자가 시작해 `card_approval`이 `user`였다. 그래서 계획자가 더한 카드를 11-12에도 사용자가 하나씩 직접 승인했다. 사용자: 새로 만들어진 카드가 full 권한에서 자동 승인되지 않아 너무 불편하다. auto 모드의 자동 검토도 같이 처리해야 한다.
- 결정(사용자): 계획자가 실행 중인 보드에 더한 카드는 보드의 승인 방식과 상관없이 프로젝트 권한 모드대로 승인한다. full은 다음 look이 승인하고, ask는 사용자를 기다리고, auto는 `CardApprovalReviewer`가 검토한다.
  - full은 이미 도구 호출·밖 쓰기·코드 스킬 저장을 묻지 않고, auto는 그것들을 classifier가 판정한다. 카드 승인만 Plan을 누가 승인했는지로 정하면 사용자가 고른 권한 모드와 어긋난다.
  - ask는 전처럼 사용자를 기다리므로, Plan 모드에서 새 카드마다 사용자가 승인하던 것은 ask 프로젝트에서 그대로다.
  - 권한 모드는 look마다 읽으므로 이미 돌고 있는 보드도 다음 look부터 따른다. 승인을 기다리던 카드도 함께 승인되거나 검토된다.
  - 보드가 승인 방식을 기록하던 것(`kanban_goals.card_approval`, `KanbanOrchestrator.setCardApproval`, 정책을 저장하지 못했을 때의 blocker)은 지운다. 컬럼은 마이그레이션이 지운다.
- 대체하는 결정: "outcome 장부와 이어 쓰는 Plan" 구현(2c·3 새 카드 승인)의 "누가 승인하는지는 보드를 시작할 때 `kanban_goals.card_approval`에 남긴다"와, "구체화 중에 쓴 카드는 Plan 승인으로 승인된다"의 "Plan을 다시 승인할 때 … 그 승인의 정책만 `kanban_goals.card_approval`에 기록한다".

## worker 스레드도 span을 OTLP로 내보낸다 (2026-11-12)

- 계기: native worker에 명령·native 호출·단계별 span을 달았는데(`1ebfff36`), dev 수집기에는 하나도 오지 않았다. worker 진입점에는 실패 span recorder만 있고 exporter가 없었다. "개발용 관측과 프로파일링 도구"(2026-10-18)에서 "worker 내부 span은 이번 범위에서 내보내지 않는다"고 미뤄 둔 것이다. 그 뒤로 worker 안 시간을 재지 못한 기록이 남아 있다(SQLite 쓰기 잠금 항목).
- 결정: worker 진입점 6곳(코드·가져오기·임베딩·rerank·native search·샌드박스)이 `workerObservabilityLayer`를 프로그램 전체에 준다. owner와 같은 `OtlpTracer.layerFromConfig`를 worker용 실패 span recorder 아래에 깐다. worker는 `env`를 따로 받지 않아 owner의 `OTEL_*`를 물려받으므로, 변수가 없으면 아무것도 내보내지 않는 것도 owner와 같다. trace는 Effect RPC가 넘긴 부모로 이미 이어져 있어, worker span은 owner의 요청 span 아래에 붙는다(`NativeOwner.execute ← Execute ← Execute ← NativeWorker.save`).
- 확인: 따로 띄운 수집기와 native owner로 768차원 78,280개 인덱스에 publish 부하를 줬다. 같은 부하에서 dev의 19:28 실패(`save`, `request-timeout`)가 재현됐고(207회 중 1회), span으로 보니 2초를 넘긴 것은 `fsync`(78ms)가 아니라 쓰기 단계(3,781ms)였다. 디스크 쓰기와 `sync`를 계속 돌린 동안이다. 평소 `save`는 쓰기 17ms, `fsync` 7ms, rename 2ms다.

## 보고서 채택과 기억 승격을 걷어낸다 (2026-11-12)

- 계기: Work Trace에 백그라운드 셸 기록만 쌓이는 것을 정리하다가, 부모가 `adopt_subagent_reports`로 최종 답에 쓴 보고서를 남기고 `promote_memory_candidate`로 그것을 프로젝트 기억으로 올리는 사슬을 살폈다. 사용자 DB에는 승격 후보가 한 건도 없었다. 승격에 필요한 claim id는 모델이 볼 수 있는 곳에 나오지 않아, 이 사슬은 끝까지 이어진 적이 없다. 채택 기록도 Work Trace 상세의 "답변 출처"에만 보였고, 그것을 읽어 판단하는 곳은 없었다. Goal 완료 근거는 run의 `tool_result` 노드를 쓰고 채택 기록에 기대지 않는다.
- 결정(사용자): 호출이 없다는 이유보다 지금 이 사슬이 유효한지를 보고, 고쳐 살리지 않고 걷어낸다.
  - 도구 `adopt_subagent_reports`·`promote_memory_candidate`·`use_promoted_memory`와 `KnowledgePromotions` 서비스, 승격·채택 지시문을 지운다. 지운 도구 이름은 기록된 run에 남아 있으므로 `retiredToolEffects`에 쓰기 도구로 둔다.
  - `find_memory`는 승격된 기억을 쓴 기록(`memory_usage_events`)을 남기지 않으므로 읽기 도구가 된다.
  - 마이그레이션이 `final_answer_claims`·`final_answer_sources`·`final_answer_notifications`·`memory_candidates`·`memory_candidate_evidence`·`memory_usage_events`를 지운다. 예전 승격이 만든 topic 노드는 기억으로 남고, 후보·사용 기록만 사라진다.
  - Work Trace 상세의 "답변 출처"·"프로젝트 기억" 칸을 뺀다.
- 대체하는 결정: "메모리 승격 결정은 후보 행 하나로 둔다"(2026-11-04)와, 하위 에이전트 보고서를 "조회와 채택은 분리하며 최종 답변의 근거는 기존 `adopt_subagent_reports`로 기록한다"는 줄. 부모는 보고서를 `get_subagent_reports`로 읽고 답에 쓰기만 한다.
- 다음: 백그라운드 작업(셸·외부 에이전트)을 Work Trace에서 떼어 자기 저장소로 옮기고, Work Trace는 지금 돌고 있는 작업만 보이게 다시 짠다.

## 에이전트가 저장한 스킬은 앱 저장소에 후보로 두고, 검토를 통과한 것만 정식 스킬로 올린다 (2026-11-12)

- 계기: 세션 `dcdab4da`의 카드 c4가 12번 실행되며 같은 이유로 검증에 떨어졌다. 계획자가 replan(plan v5)에서 `git-diff-range-paths` 스킬을 수락 기준에 적었다. 이 스킬은 사용자 checkout(`/Users/creejee/work/web`)에만 있고 커밋되지 않았다. 카드 worktree는 Goal 브랜치의 커밋에서 갈라지므로 그 스킬이 없었다. 원인은 스킬 목록(`Skills.catalog`)과 실행(`CodeSkills.program`)이 모두 run의 root에서 스킬을 찾는다는 데 있다. 계획자의 root는 사용자 폴더이고, 카드의 root는 카드 worktree다. 사람이 쓸모 있다고 남긴 스킬도 커밋하지 않으면 카드는 볼 수 없다.
- 검토하고 버린 안:
  - 카드도 사용자 폴더의 `.agents/skills`를 읽는다. 사용자가 정리하며 `git clean`이나 `git stash -u`를 하면 스킬이 사라지고, 브랜치를 바꾸면 목록이 바뀐다.
  - Goal마다 임시 스킬을 두고 Goal이 끝날 때 사람이 남길 것을 고른다. 카드가 만드는 일회성 스킬은 질을 장담할 수 없고, 고르는 일이 Goal마다 사람에게 간다.
  - 정식으로 올릴 때 커밋한다. 사용자가 커밋하지 않은 파일을 앱이 사용자 브랜치에 커밋하게 된다. Goal 브랜치는 시작할 때 갈라지므로 Goal 도중에 올린 스킬은 여전히 보이지 않는다.
  - 카드 worktree를 만들 때 커밋 안 된 스킬을 복사한다. 원본이 바뀌면 카드마다 다른 목록을 본다.
- 결정(사용자):
  - 스킬은 두 상태로 나뉜다.
    - **후보**: `save_code_skill`로 저장한 스킬이다. 저장한 대화(session)의 run만 본다. 카드 에이전트와 검증자는 Goal 대화의 session으로 돌기 때문에, 같은 Goal의 채팅·계획자·카드·검증자가 같은 후보를 본다.
    - **정식**: 검토자가 승인했고 사용성 면에서 필요하다고 본 후보다. 프로젝트의 모든 run이 본다.
  - 원본은 앱 저장소(SQLite)에 둔다. `git clean`, stash, 브랜치 전환과 상관없이 남는다. 대화를 지우면 그 대화의 후보도 지운다.
  - 다른 에이전트와 공유: 정식 스킬은 사용자 폴더 `.agents/skills/<name>`에 사본을 쓴다. 사본은 커밋하지 않고, 커밋할지는 다른 파일처럼 사용자가 정한다.
    - 사본이 없으면 앱이 다시 쓴다.
    - 사본이 앱이 마지막으로 쓴 내용과 다르면(사람이나 다른 에이전트가 고쳤으면) 그 내용을 새 후보로 받고 사본은 건드리지 않는다. 검토를 통과하기 전까지는 원본을 쓴다.
  - 다른 에이전트가 `.agents/skills`에 넣은 커밋 안 된 스킬도 후보로 받는다. 이 후보에는 대화가 없으므로 검토를 통과하기 전에는 어느 run에도 보이지 않는다. 계획자가 카드에 적었는데 카드는 못 쓰는 일이 생기지 않게 하기 위해서다. 발견하면 바로 검토한다. 지금 web 저장소의 커밋 안 된 3개(`git-diff-range-paths`, `git-fetch-switch-branch`, `git-ref-list`)도 이 경로로 처리한다.
  - 모든 run이 같은 규칙으로 목록을 만든다.
    - 대상: run root의 `.agents/skills` 중 git에 커밋된 것(HEAD 기준, git 저장소가 아니면 전부), 정식 스킬, 이 대화의 후보.
    - 이름이 겹치면 이 대화의 후보, 정식, 커밋된 것 순으로 우선한다.
    - 카드에서는 정식 스킬과 후보를 앱 저장소의 원본으로 실행한다. 사용자 폴더 경로를 카드 worktree로 바꾸는 규칙(`pathMapped`)은 그대로 쓴다.
  - 검토자는 모델이다. auto 모드 권한 검토처럼 저렴한 모델을 한 번 부른다.
    - 근거로 스킬 내용, 이 앱의 실행 기록(성공·실패, 어느 대화에서 썼는지), 비슷한 기존 스킬 목록을 받는다.
    - 정식으로 올릴지, 후보로 둘지를 이유 한 문장과 함께 답하고, 판정은 기록으로 남는다.
    - "몇 번 성공하면 올린다" 같은 숫자 기준은 두지 않는다.
  - 검토 시점
    - 대화가 끝났다는 신호는 없다. 그래서 후보를 저장하거나 실행한 run이 끝나면 그 대화의 후보 중 지난 판정 뒤로 내용이 바뀌었거나 다시 실행된 것을 백그라운드에서 검토한다.
    - 다른 에이전트가 넣었거나 사본을 고쳐 생긴 후보는 발견할 때 검토한다.
  - 승인은 바꾸지 않는다. 실행은 지금처럼 (프로젝트, 이름, 프로그램 sha256) 승인 기록이 있거나 full 모드일 때만 된다. 검토자 판정은 승인을 대신하지 않는다. 그래서 다른 에이전트가 넣은 sh·ts 스킬은 정식이 되어도 승인 전에는 실행이 거부된다. 지금과 같다.
  - 커밋된 `.agents/skills`는 저장소 코드로 보고 앱이 쓰지 않는다. 정식 스킬과 이름이 같으면 사본이 그 파일을 덮으므로 사용자에게 git 변경으로 보인다.
- 열린 것: 카드에 명령 도구를 직접 줄지는 따로 정한다. 이 도구는 2026-10-14 `run_shell` 제거의 카드 예외가 된다. 이 결정은 카드가 지금처럼 `save_code_skill`로 후보를 저장한다는 전제로 한다.
- 대체하는 결정: "`run_shell`을 셸 스킬로 바꿈"(2026-10-14)과 skills README의 "코드 스킬은 표준 스킬 폴더 `.agents/skills/<name>/`에 저장한다"는 부분. 이제 저장은 앱 저장소의 후보로 하고, 표준 폴더에는 정식 스킬의 사본만 쓴다.

## 백그라운드 작업은 Work Trace에 남기지 않는다 (2026-11-12)

- 계기: Work Trace에는 하위 에이전트 작업 사이에 백그라운드 셸 실행이 3,553건 쌓여 있었다. 대화가 지워진 뒤에도 그중 839건이 `deleted subagent`라는 이름으로 남아 있었다. 사용자: Work Trace에 쉘 실행 기록이 들어갈 이유가 없다. 앞으로도 들어가지 않게 하고, 외부 에이전트 턴도 같이 뺀다. 거기서 보고 싶은 것은 칸반 작업이다.
- 결정: 백그라운드 작업(sh 스킬 실행, 외부 에이전트 턴)은 Work Trace task·attempt·event를 만들지 않고, 작업 한 개가 `background_tasks` 한 행이다. 셸 실행과 백그라운드 전환은 그대로 둔다.
  - 이 행이 끝 알림도 맡는다. `delivered_to_run_id`·`delivered_at`이 비어 있으면 아직 알리지 않은 끝이다. 부모 run은 Work Trace 알림과 함께 이것을 받고(`agent/task-notifications.ts`), 끝나지 못하면 돌려준다. 사용자가 멈춘 대화의 알림 보류(`parent_notification_holds`)도 그대로 따른다.
  - 상태는 결과의 상태다. 0이 아닌 코드로 끝난 명령도 출력을 남겼으면 `completed`이고, 출력 안의 종료 코드가 그 끝을 말한다. 그래서 Work Trace에만 쓰이던 실패 이유(`ExternalAgentFailed`, `ProcessExited`, `ProcessTimedOut`, `OperationFailed`, `ResultStorageFailed`)와 실패 단계(`process`, `finish`)를 지운다.
  - 상태 표시줄의 "백그라운드 N개"는 run-state의 `background`에서 읽고, Work Trace로 이어지지 않는다. 시작과 끝에 `run-state` 이벤트를 보낸다.
  - 끝을 저장하지 못한 작업은 데이터베이스에 실행 중으로 남지만, 이 프로세스에서 돌지 않으므로 `failed`로 읽는다. 다음 시작에 `interrupted`가 된다.
  - 마이그레이션은 예전 작업의 저장된 결과를 새 표로 옮긴다. 예전 대화가 가리키는 taskId도 `get_background_result`로 계속 읽고, 그 끝은 이미 알린 것으로 친다. attempt의 thread가 `background-`로 시작하는 task를 모두 Work Trace에서 지우고(지운 대화의 것 포함), `background_task_results`를 지운다.
- 확인: 사용자 DB 사본(2GB)에서 마이그레이션이 8.7초에 끝났고, 3,553건이 옮겨졌으며 Work Trace에 남은 백그라운드 attempt는 0건, 외래 키 위반은 없었다.
- 다음: Work Trace를 지금 돌고 있는 작업만 보이게 다시 짠다.

## Work Trace는 지금 진행 중인 작업만 보인다 (2026-11-12)

- 계기: 사용자: Work Trace를 아예 다시 짜서 지금 돌고 있는 것만 보이게 한다. 진행 중인 작업은 칸반 카드 작업과 하위 에이전트, 그 둘만 보이면 된다.
- 결정: Work Trace 패널은 열린 대화의 세션 trace에서 끝나지 않은 작업(queued·running·waiting·blocked·resuming, 보관·삭제 요청 없음)만 목록에 둔다. 칸반 카드 실행과 검증기도 세션 subagent로 돌아 Work Trace task가 되므로, 세션 trace에 있는 것이 곧 그 두 종류다.
  - "실시간 / 전체 기록" 전환과 프로젝트 trace(`GET /api/projects/:project/trace`, `.../trace/tasks/:task`, `AgentChat.projectTraceTree`·`projectTraceTask`, 저장소의 `projectTaskTree`·`projectTaskDetail`·`projectLatestCursor`)를 지운다. 패널은 대화가 열려 있을 때만 그린다.
  - 사용자가 고른 작업은 끝나도 상세에 그대로 남는다. 목록에서는 빠진다. 고른 작업이 없으면 첫 진행 중 작업의 상세를 보인다. 대화 안 작업 카드에서 끝난 작업을 열어도 그 상세를 보인다.
  - 작업 상세는 세션 trace 키 아래의 쿼리라 trace 이벤트가 오면 목록과 함께 다시 읽는다.
  - 대화를 지운 뒤 남던 Work Trace 행은 "지운 대화의 Work Trace도 같이 지운다 (2026-11-12)"에서 지운다.

## 지운 대화의 Work Trace도 같이 지운다 (2026-11-12)

- 계기: Work Trace가 진행 중인 작업만 보이게 되자, 대화를 지운 뒤 남던 task 묘비(`origin_session_id`가 NULL)는 어떤 화면도 보이지 않는 행이 됐다. 사용자: 지우자.
- 결정: 대화 삭제(`purgeSession`)가 그 대화의 Work Trace를 함께 지운다. task 묘비와 attempt·invocation·이벤트·산출물·알림, task의 lifecycle operation과 영수증이 대상이다. 대화 자신의 lifecycle operation과 개수만 담은 영수증만 남고, 영수증 `purged_counts`에 지운 task 수(`tasks`)를 적는다.
  - 대화 삭제 전에 각 task를 지우는 단계(살아 있는 하위 에이전트를 멈추고 묘비로 만든다)는 그대로 둔다. 멈추는 순서를 지키기 위해서다.
  - 마이그레이션이 이미 남아 있던 행(origin이 NULL이거나 없는 대화를 가리키는 task)을 같은 범위로 지운다.
  - Goal 기록을 대화와 함께 지운 "Goal을 실행한 대화를 지우면 Goal 기록도 같이 지운다 (2026-10-25)"와 같은 방향이다.

## 파일을 쓰는 native 명령은 reply 기한을 15초로 둔다 (2026-11-12)

- 계기: 2026-11-11 19:28 dev에서 `save`가 2초 reply 기한을 넘겨 `request-timeout`이 났고, 벡터 색인이 재시작 전까지 멈췄다. 부하 테스트(768차원 78,280개, 32MB)에서 다른 프로세스가 디스크 쓰기와 `sync`를 계속하는 동안 207회 중 1회 같은 실패가 재현됐다. 그 `save`는 3.9초였고 거의 전부 파일 쓰기였다(`fsync` 78ms). 평소 `save`는 27ms다.
- 결정: `save`·`lexical-apply`·`lexical-reset`의 reply 기한을 2초에서 15초(`writeTimeout`)로 늘린다. 이 기한은 멈춘 worker를 가려내는 것이다. 디스크가 늦어 오판하면 벡터 색인이 owner를 다시 열 때까지 멈추고, 진짜 멈춘 worker를 늦게 알아채는 비용은 실패가 조금 늦는 것뿐이라, 시작 기한(`startupTimeout`)처럼 응답하지 않는 worker만 가린다. 메모리만 다루는 `add`·`remove`·`reset`·`validate`·`vector-search`는 2초 그대로다.
- 버린 안: publish마다 저장하지 않고 몇 초에 한 번 모아 저장하기. `node_vectors`에는 벡터 본체가 없고, 시작할 때 인덱스 크기가 `node_vectors`와 다르면 인덱스를 비우고 다시 임베딩한다. commit 뒤 저장 전에 프로세스가 끝나면 17만 벡터를 전부 다시 임베딩하게 된다. commit도 저장까지 미루면 피할 수 있지만, 그동안 chunk 매핑이 없어 검색이 그 벡터를 버리는 등 publish의 의미가 바뀌어 따로 정한다.
- 남은 것: 실패한 update로 멈춘 게이트는 여전히 owner를 다시 열 때(백엔드 재시작)까지 풀리지 않는다.

## 카드 에이전트와 검증자도 스킬 카탈로그와 read_skill을 받는다 (2026-11-13)

- 계기: 채팅 run은 `SkillTools.toolsFor`로 프로젝트 스킬이 있을 때만 `skills.instructions`를 시스템 프롬프트에 넣고 `read_skill`을 도구로 주지만, 칸반 카드 에이전트(`subagent-card-agent.ts`)와 검증자는 스킬 지침도 `read_skill`도 없었다. `cardAgentToolNames`·`verifierToolNames`에는 `run_skill`만 있었다. 카드가 프로젝트가 이미 남긴 스킬(예: 테스트 돌리기 규칙)을 읽어 따라야 할 때 읽을 방법이 없었다.
- 결정: 카드 에이전트와 검증자는 채팅과 같은 경로(`SkillTools.toolsFor`)로 스킬을 본다.
  - 대상은 스킬 목록에서 이미 정한 규칙("에이전트가 저장한 스킬은 앱 저장소에 후보로 두고 (2026-11-12)")을 그대로 따른다: run root의 커밋된 `.agents/skills`, 정식 스킬, 이 Goal 대화의 후보. 카드·검증자는 Goal 대화의 session으로 돌기 때문에 같은 Goal의 후보를 그대로 본다.
  - 스킬이 있을 때만 시스템 프롬프트에 `skills.instructions`를 더하고 `read_skill` RunTool을 도구에 넣는다. 스킬이 없으면 지침도 도구도 없다(채팅과 같다).
  - 검증자는 읽기 전용이므로 `read_skill`을 추가로 받되 쓰기 도구(`write_file`, `edit_file`, `delete_file`, `save_code_skill`, 밖 쓰기)는 그대로 없다.
  - `save_code_skill`·`run_skill`의 승인 게이트는 바꾸지 않는다: 카드 에이전트는 지금처럼 저장·실행을 프로젝트 권한 모드로 물어보고, 검증자는 애초에 그 도구가 없다.
- 버린 안: 카드에 스킬 목록을 다른 방식(예: 커밋된 폴더 전체를 무조건 읽기)으로 넣기. 스킬 목록 규칙이 run마다 한 곳에 있어야 카드와 채팅이 같은 목록을 본다는 판단으로 `toolsFor` 재사용을 택했다.
- 확인: `packages/memory-agent/tests/kanban-skills.test.ts` — 카드 에이전트는 스킬이 있으면 시스템 프롬프트에 카탈로그와 `read_skill`이 있고, 없으면 둘 다 없다. 검증자는 스킬 유무와 관계없이 쓰기 도구가 없고, 스킬이 있으면 `read_skill`이 있다.

## 진행 중인 run도 줄이고, 진행 메모는 근거와 함께 남긴다 (2026-11-13)

- 계기: dev 백엔드에서 서브에이전트 run이 메시지 985개, 약 139k 토큰까지 자랐다. step 요약이 120초 제한에 한 번 걸려 그 run에서 멈췄고(a8cdb85b에서 연속 3번으로 고침), 진행 중인 run은 leave-out하지 않으므로(2026-11-04) 호출과 포인터만 쌓였다. 요약이 다 성공해도 step 블록은 20 step마다 하나씩 쌓인다(2026-11-05 "남은 한계"). 진행 중인 run에는 LLM 성공과 상관없는 크기 상한이 없다.
- 다른 구현 조사(2026-11-12, 소스와 공식 문서):
  - OpenCode, Codex(turn 중 rollover), OpenHands, Claude Code 서브에이전트는 진행 중인 run도 줄인다. 남기는 것은 첫 작업 지시, 짧은 최근 tail, 요약 하나다.
  - 요약은 이전 요약을 흡수해 하나로 유지한다(Anthropic compaction, Codex, OpenCode, OpenHands). Factory는 새로 빠지는 구간만 요약해 기존 요약에 합친다. 블록을 쌓는 곳은 찾지 못했다.
  - 요약이 실패하면 정해진 규칙으로 대체하거나(Cline `basic`, Codex는 가장 오래된 항목을 빼고 재시도, OpenHands는 입력을 줄여 재시도) run을 끝낸다(OpenCode, Codex). 계속 커지게 두는 곳은 Goose와 Claude Code다.
  - compaction 뒤에도 남는 것은 에이전트가 쓴 파일과 메모다(Anthropic memory tool, Claude Code의 plan·memory 다시 읽기, Manus `todo.md`, Codex `history-notes`). Cognition은 모델 메모만으로는 compaction을 대신하지 못했다고 적었다.
  - t3code는 compaction을 provider CLI에 맡기고 유휴 시 `/compact`만 보낸다.
- 2026-11-04가 run을 보호한 이유는 그대로 지킨다: leave-out 경계가 run 안으로 들어오자 모델이 run 지시와 방금 읽은 결과를 잃고 다시 읽었고, 다시 읽은 것이 또 밀려났다(도구 1,223번, 없는 id로 `read_tool_result` 294번). 그래서 run을 줄일 때도 run 지시, 최근 step, 진행 메모는 빼지 않는다.
- 결정(사용자):
  - 규칙 하나: 최근 tail보다 오래된 것은 run 경계와 상관없이 줄인다. 항상 남기는 것은 system prompt, 진행 중인 run을 시작한 메시지, 최근 사용자 턴 2개(`recentRawUserTurns`), 최근 step(`recentRawSteps`), run의 진행 메모다. 메인 채팅의 긴 run에도 같이 적용한다.
  - 순서: 빠질 구간을 근거(`(reread: …)`)를 남기며 요약한다. 요약이 실패하면 그 구간의 호출과 결과를 쌍으로(`paired`) 빼고, 빠졌다는 표지와 다시 읽을 id를 남긴다. LLM이 실패해도 크기 상한이 보장된다.
  - 요약은 하나로 합친다(사용자, rolling). 블록을 쌓지 않고, 새로 빠지는 구간만 요약해 기존 요약에 합친다. 줄일 때마다 앞부분 캐시를 한 번 깨지만, 줄이기는 `leaveOutAt`을 넘을 때만 일어나 드물다.
  - 강도: `leaveOutAt`을 넘으면 절반까지 내린다(지금 규칙). 저장된 대화는 바꾸지 않고 출력은 `read_tool_result`로 다시 읽을 수 있으므로 되돌릴 수 있는 압축이다. 다시 읽을 곳이 기록되지 않은 출력은 기록될 때까지 빼지 않는다.
  - 서브에이전트는 부모가 있는 세션이다(사용자, 2026-11-13). 채팅의 서브에이전트, 카드 에이전트, 검증자가 모두 같다. 메인 세션과 같은 규칙(기록, 근거, 메모, compaction, 요약)을 쓴다.
    - 계기: 처음에는 서브에이전트 기록을 RunStore에만 두고 메모가 인용한 출력만 node로 옮기려 했다. 그러면 인용되지 않은 출력은 검색에 나오지 않고, 옮긴 근거에서 주변 맥락으로 따라갈 길도 없다. 근거가 떨어져 남는다. 서브에이전트를 세션으로 보면 모든 메시지와 도구 결과가 그 자리에서 node가 되어 검색과 그래프 탐색(calls, returns, next)이 끊기지 않는다. OpenCode(child session의 `parentID`), t3code와 Codex(별도 스레드)도 서브에이전트를 별도 세션으로 돌린다.
    - 그래서 없앤다: 서브에이전트 기록을 기억 밖에 두는 것, run이 끝날 때 근거를 옮기는 단계, 서버 내부의 스레드 call 근거, `read_subagent_tool_result`(`read_tool_result` 하나로 연다), 스레드마다 메모를 두는 별도 규칙.
    - 서브에이전트 세션에는 `user` node가 없다. 첫 지시는 사용자가 아니라 부모가 한 말이라, `user`로 기록하면 사용자 말을 정정·철회할 권한(`isChangeAuthority`)이 생긴다. 지시의 출처는 부모 쪽에 이미 있는 node다. 채팅 서브에이전트는 attempt를 시작한 부모의 `run_subagent`/`resume_subagent` 호출 node, 카드 에이전트와 검증자는 attempt를 시작할 때의 Plan 버전 node다(처음에 `delegate_to_agent`로 적었으나 그것은 외부 ACP 에이전트 도구다).
    - 읽기 범위: `read_tool_result`와 기억 도구는 같은 세션 트리(부모와 자식)의 기록을 연다. 카드는 메인 세션의 출력을, 부모는 자식의 출력을 연다.
    - 양: 985개짜리 기록도 node가 된다. 도구 호출과 결과는 임베딩하지 않으므로(`embeddedKinds`는 user, assistant, topic) 늘어나는 것은 lexical 색인과 assistant 글의 임베딩이다. 검색 결과에는 어느 세션(부모, 서브에이전트, 카드)에서 나왔는지 표시한다.
  - 진행 메모: 세션에 남긴다. 세션마다 하나이므로 Goal 세션의 카드들이 동시에 돌아도 서로의 메모를 덮지 않는다. run이 끝나도 버리지 않고 같은 세션의 다음 run이 이어 쓴다. 세션을 지우면 같이 지운다.
    - 서브에이전트는 끝날 때 마지막 텍스트와 함께 자기 메모를 부모에게 돌려준다.
    - 항목마다 쓴 run과 시각을 남긴다. 근거가 불변 기록이므로 "그때 그랬다"는 사실은 계속 참이다. 지금도 참인지는 모델이 다시 확인한다.
    - 항목은 `Found`(알아낸 것), `Done`(바꾼 것·실행한 것), `Tried`(시도와 결과), `Open`(열린 질문)이다. `Open` 말고는 근거가 하나 이상 있어야 한다.
    - compaction에서 빼지 않고 요청 끝에 다시 보여 준다. 크기 상한을 넘으면 에이전트가 정리한다.
    - 메모 항목은 기억 node다(사용자). `nodes.kind`와 `edges.kind`의 `CHECK`를 바꾸려고 두 테이블을 다시 만든다(`seq`, `id` 보존). node 종류 `note`, edge 종류 `cites`(메모 → 근거)와 `supersedes`(나중 메모 → 이전 메모)를 더한다. 기존 `assistant` node와 `related`/`corrects` edge를 재사용하는 안은 버렸다. `corrects`는 사용자 권한을 뜻하고 `assistant`는 해석 대상이라, 곳곳에 메모 예외가 들어간다.
    - 메모와 정정·철회(사용자): 지금 규칙은 같은 프로젝트의 더 나중 사용자 node만 정정·철회할 수 있다(`isChangeAuthority`). 메모는 사용자 말도, 에이전트의 해석(`Interpretations`)도 아니므로 이렇게 둔다.
      - 같은 세션의 나중 메모 항목만 그 세션의 이전 메모 항목을 대체한다(`supersedes`). 에이전트가 항목을 고치거나 지우면 이 대체로 남기고, 이전 항목은 지우지 않는다.
      - 메모보다 나중의 같은 프로젝트 사용자 말은 지금 규칙대로 메모를 정정·철회한다.
      - 메모는 사용자 말이나 도구 출력을 정정·철회하지 못한다.
    - 검색(사용자): 다른 대화의 `find_memory` 결과에도 메모 항목이 나온다. 해석처럼 "에이전트 메모, 사용자 확인 아님"을 표시하고 근거 node를 같이 보인다.
  - 근거(사용자): 근거는 언제나 `Node(id)`다.
    - 누가 어떤 id를 아는가(2026-11-12 코드 기준): 모델은 자기 기록의 call id만 안다. provider가 바뀌면 replay할 때 id가 다시 붙을 수 있어(`model/history.ts`의 `renamed`) 모델이 본 id와 저장된 id가 다를 수 있다. 세션이나 스레드 id는 어느 모델도 모른다. node id는 pointer(`read_evidence <node id>`)와 `find_memory` 결과로만 본다.
    - 그래서 쓸 때 모델은 자기 기록에서 본 call id나 이미 아는 node id만 적는다. 서버가 call id를 저장된 원래 id로 되돌리고 그 결과의 node로 바꾼다(`Nodes.toolResultIds`). 기록에 없는 id는 그 항목을 거절한다. file:line은 run 안에서 바뀌므로 받지 않고, 그 파일을 읽은 call id를 근거로 쓴다.
    - 카드 출력에는 어느 카드, generation, 브랜치에서 나왔는지 남긴다. worktree 기준이라 메인 checkout과 다를 수 있다.
    - Plan 버전 node(사용자): Plan 버전마다 node를 하나 만든다. Plan 버전(`workflow_state_revisions`의 불변 행)은 기억 node가 아니고, 작성자(`author_json`)는 `User`(화면에서 고침)이거나 `Orchestrator { runId }`(call id는 남지 않음)다.
      - 계획자가 만든 버전이면 그 `update_plan`/`edit_plan` 호출 node에 edge를 잇는다. 사용자가 고친 버전에도 기준점이 생긴다.
      - 카드 세션의 출처는 attempt를 시작할 때의 Plan 버전 node다. 실행 중인 카드는 고칠 수 없으므로(`card_running`) 그 버전이 카드가 따른 버전이다.
      - 버린 안: 그 버전을 저장한 호출 node만 기준으로 쓰기. 사용자가 고친 버전에는 node가 없고, call id가 남지 않아 runId와 도구 이름으로 찾아야 한다.
  - 근거를 여는 도구(사용자): 카드와 검증자에게 `read_evidence`를 준다(631aca7c). 읽기 전용이므로 카드 능력 목록(`card-capabilities.ts`)과 계획자 글에 같이 적었다. 2026-11-12까지 카드와 검증자는 기억 도구를 받지 않았다. 일부러 뺀 것이 아니라 처음부터 주지 않았다.
  - 열 수 없는 근거: 근거 node가 읽는 run의 기억 범위(`memoryScope`) 밖이면 그 항목을 "근거 확인 불가"로 표시한다.
- 기본값(구현하며 조정, 사용자가 맡김):
  - 메모 크기 상한은 턴 요약 하나와 같은 `summaryCharacters`(6,000자)다. 넘으면 에이전트가 정리할 때까지 새 항목을 거절한다.
  - 원문으로 남기는 최근 step은 지금 `recentRawSteps`(10)이다. 그래도 넘치면 2026-11-04의 3단계대로 run 안 출력을 pointer로 바꾸고 마지막 step의 결과는 그대로 둔다.
  - 요약은 세션마다 하나다. 지난 턴과 진행 중인 run의 step을 같은 요약에 합치고, 지금 턴 요약처럼 저장해 재시작 뒤에도 쓴다. 사용자 말은 지금처럼 leave-out 표지가 원문으로 남기고, 에이전트의 진행 상태는 메모가 남긴다. 턴 블록(`summaryBlockTurns`)과 step 블록(`stepBlockSteps`)은 없앤다.
- 구현에서 정한 것(2026-11-13):
  - 요약은 세션당 한 행(`session_summaries`)이고 끝은 덮지 않은 첫 메시지(기록된 사용자 턴, 또는 step의 첫 call)다. 옛 턴 블록은 이어 붙여 그 요약으로 옮겼다.
  - 요청을 줄일 때는 보내기 전에 기다려 요약한다. 요청 하나에 한 부분(입력 60,000자, `summaryInputCharacters`)까지만 쓰고, 나머지는 표지가 대신한 뒤 다음에 줄일 때 이어 쓴다. 표지에는 뺀 메시지 수와 도구 출력 최신 20개의 node id가 있다.
  - run 뒤 백그라운드 요약(`summaryStartPercent`)은 남긴다. 요약이 한 번 생기면 비율과 관계없이 최신 사용자 턴 두 개 앞까지 이어 쓴다. 요청은 앞 요청에 이어 붙이므로 바뀐 요약은 다시 계산할 때만 보내고, 캐시를 따로 깨지 않는다.
  - 요약 쓰기는 읽은 요약과 저장된 요약이 같을 때만 바꾼다. run 안 요약과 run 뒤 요약이 겹쳐도 하나만 남는다.
  - 열 수 없는 근거 표시는 만들지 않았다. 메모 근거는 쓸 때 같은 세션 트리의 기록에서만 받으므로 같은 프로젝트의 기억 범위 안에 있다.
- 열린 것: 서브에이전트 step 상한(OpenHands 500, Goose 1000)은 이번 범위에 넣지 않는다.
- 대체할 결정: 2026-11-04 "진행 중인 run(마지막 user 메시지부터)은 빼지 않는다", 2026-11-05 "블록은 메모리에만 두고 run이 끝나면 버린다"의 블록 누적 부분, 서브에이전트 기록을 기억에 넣지 않고 RunStore 스레드에만 두는 것(`read_subagent_tool_result`).

## 작업 규칙은 임베딩으로 고르지 않고, 카드가 가리키는 규칙은 카드에 보낸다 (2026-11-13)

- 계기: 재시작 뒤 첫 턴의 `WorkflowRules.ruleVectors`가 4.8–9.3초 걸렸다. 스킬마다 만든 규칙(`skill.<scope>.<name>`, 이 프로젝트는 스킬 폴더 80개와 전역 17개)을 한꺼번에 임베딩했기 때문이다. 질문 문장도 턴마다 임베딩했다. 벡터는 앱 메모리에만 있었고, 보드에 남는 것은 계획자가 step의 `ruleRefs`에 적은 규칙 id뿐이었다. 그런데 카드 에이전트와 검증자에게 가는 메시지에는 `ruleRefs`도 규칙 본문도 없어서, 보드의 `ruleRefs`는 실행에 영향이 없었다.
- 결정(사용자):
  - 스킬을 규칙 후보로 만들지 않는다. 스킬 목록과 설명은 이미 `skillsInstructions`로 지침에 들어가고(최대 100개, phase와 무관), `read_skill`로 읽는다. 규칙 소스는 내장 규칙과 `.agents/workflow-rules.json`이다.
  - 규칙을 임베딩으로 고르지 않는다. 남은 recommended 후보는 내장 3개와 프로젝트 규칙 파일뿐이므로 phase에 맞는 규칙을 모두 보내고, 적용 여부는 모델이 판단한다(`workflowRulesFor`). 단어 일치로만 고르는 안은 버렸다. 한국어 대화가 영어 규칙 단어와 맞지 않아 거의 아무것도 고르지 못한다. 쓰지 않게 된 `terms` 필드는 지웠다. 기존 규칙 파일의 `terms`는 decode할 때 무시된다.
  - 카드의 `ruleRefs`가 가리키는 규칙의 본문과 근거를 카드 메시지에 넣는다(`referencedRules`). 카드 에이전트에는 phase가 `execute`인 규칙만, 검증자에게는 `verify`인 규칙만 보낸다. 계획 규칙(`workflow.plan.actionable` 같은 것)은 카드 실행에 맞지 않고, `workflow.plan.readonly`는 카드에게 파일을 바꾸지 말라고 읽힌다. 지금은 없는 규칙을 가리키는 ref(옛 Plan의 `skill.*`)는 뺀다. 규칙 파일은 카드 worktree가 아니라 프로젝트 폴더에서 읽는다. git이 추적하지 않는 파일은 worktree에 없다. 읽지 못하면 규칙 없이 카드를 돌린다.
- 남은 한계:
  - 계획자는 goal·plan phase 규칙만 보므로, 카드까지 가는 규칙은 plan과 함께 execute나 verify가 붙은 규칙뿐이다. 내장 규칙 중에는 `workflow.plan.migration`, `workflow.plan.testing`이다. execute나 verify만 붙은 규칙은 카드가 가리킬 수 없다.
  - 검증자가 규칙의 근거까지 확인하므로 판정이 전보다 엄격해질 수 있다.
  - Goal 검증자와 outcome 검증자에는 규칙을 보내지 않는다. 규칙은 카드 단위로 붙는다.
- 대체하는 결정: 2026-11-11 "턴 시작에서 모델 호출까지 기다리지 않아도 되는 것을 줄인다"의 규칙 벡터 미리 만들기.

## 스킬은 목록으로 보이지 않고 find_skill로 찾는다 (2026-11-13)

- 계기: run이 시작할 때 지침에 넣던 스킬 목록(`skillsInstructions`)이 100개에서 잘렸다. 이 프로젝트의 대화 하나는 폴더 스킬 54개와 앱이 둔 스킬 67개를 합해 121개였고, 이름순 뒤쪽(`vp-check`, `turbovec-build` 등)이 빠졌다. 정식 스킬이 커밋된 같은 이름의 폴더를 대신한 뒤 잘리면 둘 다 보이지 않았다. 목록은 run 시작 때의 사본이어서, run 도중 지운 스킬은 남고 도중에 저장한 스킬은 없었다. 이름을 모두 넣어도 같은 문제가 남는다(사용자).
- 결정(사용자):
  - 지침은 스킬 이름을 하나도 담지 않는다. `find_skill`로 찾고 `read_skill`로 읽으라는 안내만 두므로 run마다 같고 프롬프트 캐시가 유지된다. 두 도구는 스킬이 없는 프로젝트에도 항상 준다. 부를 때 카탈로그를 읽기 때문이다.
  - `find_skill`은 부르는 순간의 카탈로그(`ProjectSkills.catalog`, 후보와 커밋된 폴더 규칙 그대로)에서 찾는다. 지운 스킬은 나오지 않고 방금 저장한 스킬은 나온다. 순위는 단어 일치와 임베딩 cosine을 reciprocal rank fusion(k=60)으로 합한다. 단어 일치는 질의 단어가 스킬 단어로 시작하면(한국어 조사, 영어 어미) 맞은 것으로 보고, 맞은 단어의 BM25 idf를 더한다. 대부분의 스킬이 가진 단어("the", "run")는 순위를 거의 바꾸지 않는다. 기준 점수(cutoff)는 두지 않고 상위 8개를 준다.
  - 작업 규칙과 달리 여기서는 임베딩을 쓴다. 후보가 백 개를 넘고, 한국어 요청이 영어 설명과 단어로 맞지 않기 때문이다. 대신 턴이 임베딩을 기다리지 않게 한다. 스킬 벡터는 `name: description` 텍스트의 SHA-256과 embedder identity로 `skill_vectors`에 저장한다. 재시작해도 다시 만들지 않고, 바뀐 텍스트만 만든다. 없는 벡터는 run 시작과 검색 때 background 우선순위로 만들고, 검색도 기다리지 않는다. 이 프로젝트의 스킬 122개 설명을 CPU에서 임베딩하는 데 215초가 걸렸다. 그동안 그 스킬은 단어로만 순위가 정해지고, 질문을 임베딩하지 못하면 모든 스킬이 단어로만 정해진다. 그럴 때 `find_skill` 결과는 단어로만 견준 스킬 수를 `note`로 알린다.
  - 실제 카탈로그(122개, CPU gemma)에서 확인했다. 질문 임베딩은 300–450ms였다. "테스트 돌려줘", "타입체크 해줘", "의존성 설치"는 단어가 하나도 맞지 않았지만 의미로 test·typecheck·`vp-install` 스킬을 찾았다. "lint랑 포맷 확인해줘"에서 `vp-check`가 빠진 것은 이 대화의 후보 `vp-check` 설명에 lint가 없어서다.
- 남은 한계:
  - 모델이 있는 줄 모르는 스킬은 찾지 않을 수 있다. 다음 단계로, 사용자 요청마다 맞는 스킬 몇 개를 대화에 붙이는 추천과 그 추천을 고르는 decision router 모델 설정을 둔다.
  - 지운 스킬과 바뀌기 전 텍스트의 벡터는 지우지 않는다. 행 하나가 차원 × 4바이트(gemma 3KB)이고, 다른 embedder의 벡터만 새 벡터를 저장할 때 지운다.
  - 카드 에이전트와 검증자는 전과 같이 스킬 도구가 없고 `run_skill`만 쓴다.

## 사용자 메시지마다 맞을 수 있는 스킬을 대화에 붙인다 (2026-11-13)

- 계기: 스킬 목록을 지침에서 뺀 뒤(위 결정), 모델은 있는 줄 모르는 스킬을 `find_skill`로 찾지 않을 수 있다.
- 결정(사용자): 사용자가 시작한 run의 첫 모델 호출 전에, 그 사용자 메시지로 `SkillSearch.find`를 불러 상위 3개를 오케스트레이터 메시지로 메시지 바로 뒤에 넣는다(`skillSuggestions`). 설명은 200자까지 보낸다.
  - 지침이 아니라 대화에 넣는 이유: 지침에 넣으면 메시지마다 요청이 처음부터 바뀌어 프롬프트 캐시를 잃는다. 저장하지 않고 요청에만 넣으면 다음 run에서 빠지므로 그 자리부터 캐시를 잃는다. task 알림과 같은 방식으로 thread에 저장해 이후 요청이 같은 자리에 보낸다.
  - 후속 run(오케스트레이터 메시지로 끝남)과 다시 시작한 run(도구 결과로 끝남), 보고서 세션에는 붙이지 않는다. 대화 중간에 큐에서 들어온 사용자 메시지에도 붙이지 않는다.
  - 턴이 임베딩 모델 적재를 기다리지 않는다. 적재 전이면 단어로만 고르고, 검색이 실패하면 붙이지 않는다.
  - 메시지는 `next: "run"`이라 run을 시작한 메시지로 세지 않는다(compaction). 페이지는 오케스트레이터 말풍선에 "맞을 수 있는 skill: 이름들"로 보인다.
- 남은 한계:
  - 기준 점수가 없어서, 스킬이 하나라도 벡터를 가지면 맞지 않는 메시지에도 3개를 붙인다. 고르는 일은 다음 단계의 decision router 모델이 맡는다.
  - 저장된 추천은 그때의 스킬이라 나중에 지운 스킬을 가리킬 수 있다. 메시지가 `find_skill`이 지금 상태를 준다고 적는다.

## Goal·Plan의 메인 채팅도 plain chat과 같은 도구를 가진다 (2026-11-13)

- 계기: `shaping`·`running`·`completed`의 메인 채팅(계획자)은 읽기 도구만 받았다. 카드 에이전트도 git 상태를 바꾸지 못해서, Goal 안에서는 rebase·fetch·브랜치 전환·패키지 설치를 아무도 하지 못하고 사용자가 손으로 했다. 계획자는 밖의 파일을 읽지 못해 거부 원인을 추측으로 안내했고, 오케스트레이터 알림이 시키는 `get_subagent_reports`도 없었다.
- 결정(사용자): 도구는 plain chat과 같게 주고, 쓰임은 모델에게 맡긴다.
  - 파일 쓰기, `run_skill`, 밖의 파일 도구, 위임, 서브에이전트, `memo`, 쓰기 가능한 MCP 도구를 모든 phase에서 준다. 승인은 permission mode를 그대로 따른다.
  - 역할은 도구가 아니라 지침으로 나눈다. 카드가 할 수 있는 일은 카드로 계획하고, 계획자는 카드가 못 하는 일(git 상태, 패키지 설치, 결정을 위한 기존 검사 실행, 사용자가 시킨 작은 변경)만 직접 하고 보고한다. 카드에 넣지 못하는 일은 할 수 있으면 직접 하고, 못 하면 Plan의 risks에 사용자 몫으로 적는다.
  - 카드 에이전트와 검증자의 도구, `.git`·credential 제한은 바꾸지 않는다. 보고서 세션은 전처럼 읽기만 한다.
- 남은 한계: 계획자가 보드가 도는 중에 메인 checkout을 고치면 다음 카드가 시작하는 기준이 바뀔 수 있다. 지침으로만 막는다.
- 대체하는 결정: 2c Goal 모드 구현의 "프로젝트 도구는 읽기만 한다".

## Goal 브랜치가 사용자 브랜치와 충돌하면 에이전트가 먼저 푼다 (2026-11-13)

- 계기: Goal 두 개가 대상 브랜치 `main`과 충돌해(각각 6개 파일, 1개 파일) `MergeConflict` 판단을 기다렸다. 사용자: 굴러가는 Goal의 충돌을 자동으로 풀고 싶다. 2026-11-11 결정은 이 충돌을 "사용자 브랜치를 건드리는 일"이라 범위 밖에 뒀다. 그런데 `mergeTargetIntoGoal`은 사용자 브랜치를 Goal 브랜치 **안으로** 합치고, 사용자 브랜치는 Goal 검증을 통과한 뒤에만 `--ff-only`로 움직인다. 그래서 충돌을 풀어도 사용자 브랜치가 위험해지지 않는다.
- 결정(사용자):
  - merge queue는 `GoalMergeConflict`를 받으면 merge 상태를 `ResolvingConflict{files}`로 두고, Goal 단위 checkout(`.goal`)에서 Goal head에 대상 commit을 `git merge`해 충돌 표시를 남긴다(`CardWorktrees.conflictCheckout`).
  - 해결 에이전트(`GoalConflictResolver`, 실행자 모델, 카드 에이전트와 같은 도구)가 그 checkout에서 양쪽 변경을 살려 충돌 표시를 푼다. 둘 다 살릴 수 없으면 사용자 브랜치의 동작을 지키고 Goal 쪽을 맞춘다. 커밋·abort는 하지 않는다.
  - owner가 merge commit을 만들고, Goal 브랜치를 merge를 시작한 head에서만 옮긴다(`update-ref` CAS). 그 commit이 대상 commit을 담는지 확인한다. 그다음은 전과 같다: `GoalVerifier`가 새 head를 검증하고, 통과하면 대상 브랜치를 옮긴다.
  - 표시가 남으면 같은 checkout에서 남은 파일을 메모로 주고 다시 돌린다. 3번(`conflictTries`, 카드의 `conflictRoundsBeforePerson`과 같다)까지 풀지 못하거나 에이전트가 실패하면(모델 미선택 포함) 지금처럼 `MergeConflict`로 사람에게 묻는다. Goal 브랜치가 그사이 움직였으면 커밋하지 않고 merge 상태를 비워 다음 pass가 처음부터 한다.
  - 같은 충돌(Goal, Goal head, 대상 head)은 owner 메모리에서 한 번만 에이전트에게 준다. 다시 나면 사람에게 묻는다. owner가 다시 시작하면 한 번 더 시도한다.
- 남은 한계:
  - 다른 Goal이 merge된 뒤 대상을 받아들이는 `takeUpstream`의 충돌은 전처럼 그 Goal의 merge 때 다룬다.
  - 이미 `MergeConflict`를 기다리는 Goal은 그대로 기다린다. 판단에서 "해결함"을 고르면 다시 merge를 시도하며, 이번에는 에이전트가 먼저 푼다.
- 대체하는 결정: 2026-11-11 "카드가 Goal 브랜치와 충돌하면…"의 범위 항목("Goal 브랜치를 사용자 브랜치에 merge하다 생긴 충돌은 그대로 사람에게 묻는다"), 칸반 프로젝트 스케줄러(2026-10-18)의 "대상과 충돌하면 `MergeConflict`를 묻는다".

## 사용자 메시지마다 스킬을 붙이지 않는다 (2026-11-13)

- 계기: 위 "사용자 메시지마다 맞을 수 있는 스킬을 대화에 붙인다"를 쓰자, 기준 점수가 없어 "이거 db조회해서…" 같은 메시지에도 `gh-release-tag, agent-typecheck, react-router-typegen`이 붙었고, 메시지마다 말풍선이 보였다. 그 결정의 경위를 다시 보니, 사용자가 생각한 decision router는 모델이 `find_skill`로 찾을 때 후보를 고르는 자리였다. 메시지마다 먼저 붙이는 추천은 에이전트가 덧붙인 안이었다. 또 승인받을 때는 "매 턴 새로 만들어 지운 스킬은 나오지 않는다"고 설명했지만, 구현은 캐시 때문에 thread에 저장해 지운 스킬을 가리킬 수 있었다.
- 결정(사용자): 메시지마다 추천을 붙이지 않는다. 스킬은 모델이 `find_skill`로 찾고, decision router는 그 검색 결과를 고르는 데 둔다.
  - 이미 저장된 추천 메시지(`OrchestratorNote.skills`)는 지우지 않는다. 저장된 대로 모델에 보내고 페이지도 그대로 보인다.
  - `SkillSearch.find`의 `waitForModel`(추천이 모델 적재를 기다리지 않게 한 옵션)도 뺀다. `find_skill`은 늘 기다렸다.
- 남은 한계: 모델이 있는 줄 모르는 스킬은 찾지 않을 수 있다는 문제는 지침("검사·빌드 같은 작업 전에 find_skill을 부른다")으로만 막는다.
- 대체하는 결정: 위 "사용자 메시지마다 맞을 수 있는 스킬을 대화에 붙인다 (2026-11-13)".

## find_skill의 결과를 decision router 모델이 고른다 (2026-11-13)

- 계기: `find_skill`은 기준 점수 없이 단어·의미 순위의 상위 8개를 준다. 맞는 스킬이 없어도 8개가 나오고, 맞지 않는 스킬이 섞인다. 사용자가 처음 낸 decision router는 이 자리, 모델이 찾을 때 후보를 고르는 자리였다(위 "사용자 메시지마다 스킬을 붙이지 않는다").
- 결정(사용자):
  - 사용자가 skill router 모델(`skillRouterModel`)을 고르면, `find_skill`은 검색 상위 20개를 그 모델에게 질의와 함께 보내고, 모델이 고른 것만 그 순서로 최대 8개 준다. 고른 것이 없으면 빈 목록이다.
  - 모델이 후보에 없는 이름을 답하면 뺀다. router는 검색이 찾은 스킬 밖으로 나가지 않는다.
  - 모델을 고르지 않으면 router는 꺼지고 전처럼 검색 상위 8개를 준다. Goal 역할 모델과 달리 선택된 모델로 돌아가지 않는다. `find_skill`을 부를 때마다 모델 호출이 하나 늘기 때문이다.
  - router가 실패하면(모델 오류, 30초 초과, 읽을 수 없는 답) 검색 상위 8개를 주고, 맞지 않는 것이 있을 수 있다고 `note`로 알린다. 실패는 경고 로그로 남긴다.
  - router는 질의와 후보의 이름·설명만 본다. 대화는 보내지 않는다. 사용량은 `skill-routing` 목적으로 기록한다. 추론 단계는 사용자가 고른 그대로 쓴다.
  - 설정 위치는 Skills 설정 페이지다. 모델 목록 검증은 Goal 역할 모델과 같다(`ActiveProvider.chooseFor`).
- 남은 한계: router가 고르는 후보는 검색 상위 20개뿐이다. 단어도 의미도 멀어 20위 밖에 있는 스킬은 router도 고를 수 없다.

## 인자만 바꿔 같은 실패를 되풀이하는 도구 호출도 막는다 (2026-11-14)

- 계기: 사이드바 정리 Goal(세션 `cc6157a4`)의 검증이 오래 걸렸다. 서브에이전트 스레드를 재 보니 도구 실행은 약 99분이고, 나머지 대부분은 모델 차례(약 5,200회)였다. s5 카드는 `i18n-extract`를 엉터리 플래그로 바꿔 가며 825번 연달아 실패했고, Goal 레벨 검사는 `update_memo`를 같은 근거 오류로 수천 번 되풀이했다. 반복 감지는 인자까지 같은 호출만 셌다.
- 결정(사용자 승인): 한 도구가 인자와 상관없이 같은 방식으로 20번 연달아 실패하면, 다음 호출을 한 번 거절하고 이유를 알린다. 거절 뒤에 또 거절되면 run을 `repeated_tool_call`로 멈춘다. 다른 도구 호출이 끼면 세기를 새로 시작한다.
  - 같은 실패: 명령은 상태·종료 코드·stdout·stderr(명령줄 제외), `error`를 담은 결과는 결과 전체, 실패한 호출은 메시지로 비교하고, 숫자(pid·시각·번호)는 빼고 본다.
  - 20의 근거: 지금까지의 모든 스레드에서 정상 작업의 같은 도구·같은 실패 연속은 최대 11번이었고, 멈춘 루프는 241번 이상이었다.

## wording 검사의 Kiwi 모델은 사용자 캐시 폴더 한 곳에 둔다 (2026-11-14)

- 계기: 모델은 `node_modules/.cache/wording`에 받았다. 카드 worktree는 `node_modules`를 새로 설치하므로 모델이 없고, 샌드박스는 GitHub를 막아 받지도 못했다. 세션 `cc6157a4`의 검증은 라운드마다 89~116건의 같은 다운로드 실패를 내고, 검증자가 그것을 매번 환경 오류로 다시 분류했다.
- 결정(사용자 승인): 모델을 사용자 캐시 폴더(`$XDG_CACHE_HOME`, 없으면 `~/.cache`)의 `context-generactive-agent/wording/kiwi-<version>`에 둔다. 모든 checkout과 worktree가 한 벌을 읽는다. 샌드박스 안에서는 네트워크가 막혀 받지 못하지만, 사용자 쪽 `vp check`(커밋 hook 포함)가 한 번 받아 두면 worktree는 그것을 읽는다. 받기·검증·풀기 방식은 그대로다.

## 호환 모델 선택은 엔드포인트 계정까지 담는다 (2026-11-14)

- 계기: 호환(로컬 LLM) 계정은 여러 개 등록할 수 있는데, 검증자 같은 역할 모델 칸은 "OpenAI 호환" 하나만 보여 줬다. 그 공급자는 하단 전환기에서 선택된 계정만 가리켰고, `ModelSelection`에도 계정 자리가 없었다. 역할 모델을 호환 모델로 저장한 뒤 선택된 계정을 바꾸면 그 역할도 다른 엔드포인트로 돌았다.
- 결정(사용자 승인):
  - `ModelSelection`은 구독 선택(`openai`·`anthropic`)과 호환 선택(`openai-compatible`, `account` 필수)의 유니언이다. 호환 선택의 모델 목록·이미지 입력·도구 호출·runtime은 그 선택이 적은 계정의 것을 쓴다(`ProviderRegistry.configurationOf`·`runtime(selection)`).
  - 역할 모델과 skill router 모델 칸은 구독 공급자와 호환 계정을 하나씩 따로 보여 준다(계정은 사용자가 붙인 이름으로). `/api/models`는 호환 공급자에 `account`를 받아 그 계정의 목록을 준다.
  - 이번에는 전역 선택(채팅 모델)을 바꾸지 않는다. 설정 파일에는 계속 공급자·모델·추론 단계만 저장하고, 계정은 `compatibleAccounts.selected`를 따른다. 읽을 때(`models.selected`) 그 계정을 `account`로 채운다.
  - 역할 모델 설정은 0.1.4 이후에 생겨 릴리스된 적이 없으므로, 계정 없이 저장된 호환 역할 모델을 읽는 호환 처리는 두지 않는다.
- 남은 일: 전역 선택도 계정을 담고 `compatibleAccounts.selected`를 없애는 것.

## 호스트 명령은 접근 수준을 정해 `run_command`로 실행한다 (2026-11-14)

- (2026-12-06 대체) 접근 수준(`access`)과 호스트 목록(`network`), 샌드박스에서 돈다는 부분은 "호스트 명령은 샌드박스 없이 돌리고 스캔으로 가른다 (2026-12-06)"가 대체했다. `run_command`를 두는 이유와 내장 도구 겹침 거부는 그대로다.

- 계기: 호스트 명령을 실행하는 길이 스킬 저장뿐이라, 한 번 쓰는 명령도 이름 붙은 스킬이 됐다. 사용자 DB를 읽어 확인했다.
  - 2026-11-12부터 정식 스킬이 87개 생겼다(이 프로젝트 41개). git 조회만 15개 이상이다(`git-log`, `git-merge-base`, `git-show-file`, `git-show-files`, `git-branch-diff`, `git-branch-diff-full` 등).
  - 남은 후보 316개 중 212개는 딱 한 번 실행됐다.
  - 인자를 그대로 실행하는 스킬(`sh-shell`: `"$@"`, `run-shell-script`: `sh "$SCRIPT"`)도 정식이 됐다. 한 번 승인되면 어떤 명령이든 묻지 않고 실행한다.
  - 검토 호출 791건 중 779건은 `GLM-5.3-Flash-NVFP4`였다. 나머지 12건(`claude-opus-5`, `claude-opus-5-5`)도 git 한 줄 스킬을 올렸다. 그래서 검토 모델이 아니라 구조의 문제로 봤다.
- 사용자 조건: 셸을 다 열면 에이전트가 셸만 쓴다. 닫고 필요한 것만 스킬로 만들게 하면 지금처럼 된다. 명령 실행은 안전해야 한다.
- 결정(사용자: "그렇게 해보자"): 명령을 실행해도 되는지를 저장된 이름이 아니라 그 명령이 바꿀 수 있는 범위로 정하고, 범위는 샌드박스가 강제한다. 도구 `run_command(script, access, network?, workdir?, timeoutSeconds?, yieldMs?, reason?)`를 둔다. 스크립트는 저장하지 않고 한 번 실행한다.
  - `access: "read"`: 승인도 권한 검토도 없이 실행한다. 샌드박스는 임시 폴더 밖에 쓰지 못하게 하고 네트워크를 주지 않는다. 사용자 것을 바꿀 수 없으므로 승인할 대상이 없다. 스크립트 문자열을 해석해 안전을 판단하지 않는다. 수준을 낮게 잘못 적어도 샌드박스가 쓰기를 막고 `<sandbox_violations>`로 알린다.
  - `access: "write"`: `save_code_skill`과 같은 승인을 호출마다 받는다(ask는 사용자, auto는 일상 명령 빠른 경로와 검토, full은 바로). sh 스킬과 같은 샌드박스에서 돌고 `network`의 호스트에만 접속한다.
  - 스크립트의 모든 단계가 내장 도구로 대체되는 프로그램(`ls`, `cat`, `grep`, `find`, `rm` 등)으로 시작하면 두 수준 모두 `builtin_overlap`으로 거부한다. 2026-10-14에 `run_shell`을 없앤 목적 중 "막연한 grep·rg·ls 호출을 없앤다"는 이것으로 유지한다.
  - 스킬은 쓰기 접근에서 인자를 바꿔 다시 돌릴 프로그램(테스트, 빌드, 설치)으로 남는다. 한 번 승인하고 다시 묻지 않는 것이 스킬의 값이다. 읽기 전용 git 명령은 스킬이 아니다.
- 처음 제안한 안에서 바뀐 것: "생성물 쓰기"(git이 무시하는 폴더에만 쓰고 승인 없이 실행) 수준은 두지 않았다. `srt`로 확인한 결과다.
  - 프로젝트에 쓰지 못해도 `git status`, `git log`, `git diff`는 돈다.
  - 무시 폴더만 쓰기 허용하면 vitest는 돌지만, tsc는 패키지 루트의 무시 파일 `tsconfig.tsbuildinfo`를 쓰지 못해 실패한다. 무시되는 것이 폴더만은 아니다.
  - 무시 폴더에는 git hook 폴더(`.vite-hooks/_`, `core.hooksPath`)와 다른 worktree(`.claude/worktrees`)가 있다. `node_modules/.bin`과 빌드 산출물은 나중에 샌드박스 밖에서 실행되는 코드다. 승인 없는 명령이 거기에 쓸 수 있으면 샌드박스를 벗어나는 길이 된다.
  - 그래서 승인 없는 수준은 남는 것을 쓰지 못한다. 임시 폴더만 쓰고, 홈의 패키지 캐시도 쓰지 못한다.
  - 임시 폴더만 쓰기 허용하면 vitest는 `node_modules/.vite-temp`를 쓰지 못해 실패한다. 테스트·typecheck·빌드는 쓰기 접근이다.
- 읽기 접근의 비밀 파일: 승인 없는 스크립트가 `.env`를 읽으면 그 내용이 대화에 들어간다. 파일 도구는 그런 파일을 읽지 못한다(`isCredentialPath`). 읽기 접근 샌드박스도 run의 root와 사용자 프로젝트 폴더 아래에서 같은 이름을 읽지 못하게 한다. 같은 목록에서 만든 glob(`credentialNameGlobs`)을 읽기 금지 규칙으로 준다. 쓰기 접근은 지금처럼 프로젝트의 `.env`를 읽는다(테스트가 쓴다).
- 카드: 카드 에이전트는 `run_command`를 받는다. 이것으로 "…검토를 통과한 것만 정식 스킬로 올린다 (2026-11-12)"의 열린 항목 "카드에 명령 도구를 직접 줄지"를 닫는다. 범위를 Goal 시작 때 정하지 않고 호출의 접근 수준과 샌드박스로 정한다. 검증자는 받지 않는다. 아무것도 바꾸지 않는다는 규칙 때문이고, 읽기 접근만 주는 것은 따로 정한다.
- 대체하는 결정: "`run_shell`을 셸 스킬로 바꿈 (2026-10-14)"의 "호스트 명령은 프로젝트 셸 스킬로만 실행한다".
- 확인: `tests/run-command.test.ts`(읽기 접근이 프로젝트를 읽되 쓰지 못하고 `.env`·`config/Aws-Credentials.json`을 읽지 못함, 쓰기 접근이 프로젝트를 바꿈, 읽기 호출만 승인 없이 감, 내장 도구 겹침과 읽기 접근의 `network` 거부), `tests/path-policy.test.ts`(읽기 접근 정책), `src/permissions/classifier.test.ts`(`run_command`의 일상 명령 빠른 경로).
- 하지 않은 것:
  - 이미 정식이 된 `sh-shell`·`run-shell-script`를 내리는 것, 인자를 프로그램으로 실행하는 스크립트의 저장 거부, 스킬 검토 기준.
  - 출력 전체를 파일에 두고 끝부분만 돌려주는 것. 지금은 스트림마다 앞 2KiB와 뒤 14KiB만 남긴다.
  - Linux에서 읽기 금지 glob을 펼치는 시간. srt는 Linux에서 명령을 감쌀 때 폴더를 걸어 있는 경로로 펼친다. 큰 프로젝트에서 재지 않았다.

## 프로젝트가 이미 가진 명령은 목록 하나에 적는다 (2026-11-14)

- 계기: 저장된 sh 스크립트 397개(정식 84, 후보 313)를 나눠 보니 141개(36%)가 프로젝트의 작업 실행기를 부르는 것이었다(`vp test`, `vp check`, `pnpm test`, `vp run typecheck`, `pnpm build`). 프로젝트가 이미 선언한 명령에 이름만 다시 붙인 사본이다(`agent-test`, `agent-test-all`, `repo-typecheck`, `memory-agent-typecheck`). 82개(21%)는 git 조회뿐이라 `run_command`의 읽기 접근으로 빠진다.
- 사용자 관찰: 정작 필요한 것은 대부분 비슷하다. `package.json`이나 이미 있는 도구를 찾는 일이다. gradle처럼 실행기는 여러 가지일 수 있다.
- 결정(사용자: "그렇게 구현해볼까"): 프로젝트마다 명령 목록 하나를 둔다(`project_commands` 표, `ProjectCommands`). 모델이 `save_project_commands`로 줄을 넣고 빼고, 그 프로젝트의 모든 run이 system 프롬프트 끝의 `[Project commands]`로 읽는다.
  - 앱은 작업 실행기를 알지 못한다. 실행기별 목록 명령 표를 두지 않는다. 모델이 `AGENTS.md`, CI 파일, 패키지 스크립트를 읽거나 `run_command`로 실행기에 물어 찾는다. 모든 실행기를 한 번에 찾아 주는 도구는 찾지 못했다. Nx 추론 플러그인과 VS Code 작업 감지는 실행기마다 따로 붙고, 프로젝트나 에디터에 묶인다.
  - 목록은 메모이고 권한이 아니다. 목록에 있는 명령도 `run_command`의 승인과 샌드박스를 그대로 거친다. 작업 이름은 안전을 보장하지 않는다. 작업이 부르는 파일(`node scripts/package.ts`)을 에이전트가 고칠 수 있기 때문이다.
  - 한 프로젝트에 40줄까지 두고, 줄은 한 줄 명령(200자)과 용도(120자)다. 목록 전체를 매 run에 싣기 때문이다. 넘치면 거부하고, 같은 호출에서 덜 쓸 줄을 빼게 한다.
  - 목록은 run이 시작할 때 한 번 읽는다. run이 저장한 변경은 다음 run에 보인다. 한 run의 system 프롬프트가 바뀌지 않아 프롬프트 캐시가 유지된다.
  - 낡은 줄은 모델이 고친다. 프롬프트가 "실패하면 바뀐 명령을 찾아 목록을 고친다"고 적는다. 선언 파일의 해시로 무효화하지 않는다. 어느 파일이 선언 파일인지가 다시 실행기별 지식이기 때문이다.
- 스킬 저장 거부: sh 스크립트의 모든 단계가 목록의 명령으로 시작하면 `save_code_skill`이 `project_command`로 거부한다. 단계는 `builtin_overlap`과 같은 방식으로 읽는다(`shell/script-text.ts`). 뒤에 붙은 인자와 파이프 뒤 필터는 보지 않는다.
  - 권한 모드가 `ask`인 프로젝트에서는 거부하지 않는다. 거기서는 `run_command`의 쓰기 호출마다 사용자가 승인한다. sh 스킬은 한 번 승인하면 다시 묻지 않으므로, 거부하면 테스트를 돌릴 때마다 승인 창이 뜬다. `auto`는 일상 명령 빠른 경로와 검토 모델이, `full`은 바로 실행하므로 스킬이 더하는 것이 없다.
- 일상 명령 빠른 경로: `vp`의 `install`, `add`, `remove`, `update`, `run`, `exec`, `test`, `check`, `lint`, `fmt`, `build`, `pack`을 넣었다. 그전에는 `pnpm|npm|yarn|bun`만 봐서 `vp test`가 `auto` 모드에서 매번 검토 모델로 갔다. 실행기마다 늘어나는 곳은 이 정규식 하나다.
  - 루틴 명령이라도 줄에 `docker`, `publish`, `release`, `deploy`, `notarize`가 있으면 검토 모델로 넘긴다. 그전에는 `pnpm run build:docker`가 바로 허용됐다. 작업은 이름으로 실행되므로 이름으로만 가려낸다. 빠른 경로는 `network` 호스트가 없는 호출에만 적용되므로 네트워크는 어차피 막혀 있다.
- 받는 run: 채팅 run과 그 서브에이전트, 카드 에이전트가 도구와 목록을 받는다. 검증자는 목록만 읽는다. report 대화는 받지 않는다. 프로그램(`run_code`, ts 스킬)은 도구를 부르지 못한다. 무엇을 남길지는 모델이 정한다.
- 확인하고 버린 안: 서버가 실행기의 목록 명령을 돌려 목록을 채우는 것.
  - 터미널 없이 `vp run`을 부르면 이 저장소의 작업 42개를 `이름: 명령`으로 낸다(0.8초). `package.json`과 `vite.config.ts` 양쪽이 들어 있다.
  - 읽기 접근 샌드박스에서는 실패한다. `vite.config.ts`를 읽을 때 `node_modules/.vite-temp`에 쓰기 때문이다(`EPERM`). 패키지별 `.vite-temp`만 쓰기를 열면 된다.
  - 샌드박스 밖에서 돌릴 수는 없다. 목록을 내려면 `vite.config.ts`가 실행되고, 이 파일은 에이전트가 고칠 수 있다.
  - gradle은 `./gradlew tasks`가 데몬을 띄우고 `~/.gradle`에 쓴다. 실행기마다 명령과 쓰기 폴더를 표로 두는 것은 감당할 수 없다고 봤다.
- 확인: `tests/project-commands.test.ts`(목록의 추가·교체·삭제와 순서, 상한 거부 뒤 목록이 그대로인 것, 여러 줄 명령 거부, run이 시작할 때의 목록만 프롬프트에 붙는 것, 목록 명령만 부르는 sh 스킬이 `auto`에서 거부되고 `ask`에서 저장되는 것), `src/permissions/classifier.test.ts`(`vp` 빠른 경로, 밖에 닿는 작업 이름).
- 하지 않은 것:
  - 실제 대화에서 모델이 목록을 채우고 쓰는지 확인하지 않았다. 검토 모델과 같은 약한 모델이 `save_project_commands`를 제때 부르는지가 남은 위험이다.
  - 이미 있는 정식 스킬 가운데 목록 명령의 사본을 내리는 것.
  - 사용자가 목록을 보고 고치는 화면. 지금은 모델만 바꾼다.
  - `ask` 모드에서 목록의 명령을 한 번 승인하고 다시 묻지 않는 것. sh 스킬 승인과 같은 신뢰이지만, 줄의 나머지에 들어간 셸 문법을 걸러야 해서 따로 정한다.

## 사이드바의 대화 목록은 프로젝트별 접히는 그룹이다 (2026-11-12)

- 계기: 대화 목록이 선택된 프로젝트의 것만 보여 다른 프로젝트의 대화를 열려면 프로젝트를 먼저 바꿔야 했다. 여러 저장소를 오가며 일할 때 대화가 어느 프로젝트에 있는지 목록에서 바로 보이고, 눌러서 바로 열리는 쪽이 낫다.
- 결정: `SessionSection`이 선택된 프로젝트 하나가 아니라 숨기지 않은 모든 프로젝트를 그룹으로 보여 준다. 데이터는 기존 `api.sessions`·`api.archivedSessions`를 프로젝트별로 읽는 `useAllProjectSessions`(`projectQueries.sessions`를 `useQueries`로, `appQueryKeys.project.sessions` 키 그대로)로 모으고, 새 엔드포인트와 스키마는 없다.
  - 세션이 있는 프로젝트와 현재 선택 프로젝트만 그룹으로 보인다. 읽는 중이거나 실패한 프로젝트는 그룹이 없고, 어떤 그룹도 없으면 기존처럼 Skeleton·다시 시도를 보인다.
  - 각 행은 `Session.projectId`를 반영해 `?project=…&session=…` 링크로 그 프로젝트의 대화를 바로 열고, 보관·삭제·복원은 프로젝트와 세션을 함께 이름으로 넘긴다(`useSessionLifecycleMutation`이 dual로 프로젝트를 받는다). 이벤트 무효화는 프로젝트별 키 그대로라 바뀐 프로젝트의 목록만 다시 읽는다.
  - 새 대화 버튼·작업 위치 필터·보관함·보관/삭제 메뉴·로딩/실패/빈 상태는 그룹 안으로 옮겨 간다. 프로젝트 그룹 헤더는 접히고, 현재 프로젝트는 펼쳐 둔다.
- 버린 안: 모든 프로젝트의 세션을 한 번에 읽는 엔드포인트. 응답의 프로젝트 경계가 흐려지고, 프로젝트별 캐시 키와 이벤트 무효화를 다시 만들어야 한다.

## 프로젝트 그룹 헤더는 목록 맨 위에 붙고 접힘은 브라우저에 남는다 (2026-11-12)

- 계기: 세션 목록을 프로젝트별 접히는 그룹으로 재구성하며 스크롤할 때 어느 프로젝트의 대화를 보는지 알 수 없게 됐다. 안쪽 섹션 머리줄("진행 중" 등)이 같은 자리(`top-0`, `z-10`)에 붙어 프로젝트 헤더를 덮기도 했다. 또 접은 그룹은 다시 방문하면 원래대로 돌아왔다.
- 결정: `ProjectSessionGroup`의 헤더가 목록 스크롤 맨 위에 붙는다(`sticky top-0 z-20`). 안쪽 `SessionGroup` 머리줄은 그 아래(`top-8`, `z-10`)에 붙어 두 줄이 같이 보인다.
  - 각 프로젝트의 접힘은 jotai `atomWithStorage("context-agent-session-groups-open-v1", {})`에 프로젝트별로 저장한다. 서버 렌더와 첫 렌더는 빈 기본값을 쓰고, 저장된 값은 마운트 뒤 적용되므로 hydration이 어긋나지 않는다(`ProjectSection`의 `context-agent-project-section-open-v2`와 같은 패턴). 저장이 없는 프로젝트는 이전 기본값을 따른다(선택 프로젝트는 펼침).
  - 접힌 그룹의 헤더는 그 프로젝트의 대화 수를 보이고, 스크린 리더용 이름은 Lingui 메시지 "대화 {count}개"로 쓴다.
- 버린 안: 접힘을 서버 계정 설정에 저장. 대화 목록의 펼침은 기기·창마다 다른 것이 자연스럽고, 서버 저장은 API와 스키마를 늘리는 데 비해 얻는 것이 적다.

## 사이드바 접힘 테스트는 접힌 그룹에 행이 없음을 단언하고, 브라우저 테스트 기동은 사용자 환경에서 한다 (2026-11-12)

- 계기: s2의 브라우저 테스트가 접힌 그룹에서도 행 링크를 단언해 Base UI Collapsible의 닫힌 내용 언마운트 기본 동작과 어긋났다. 이 샌드박스에서는 브라우저 테스트를 기동할 수 없어 단언과 동작의 불일치가 검증 없이 남았다.
- 결정: `SessionSection`의 프로젝트 그룹 접힘은 Base UI Collapsible의 기본(닫힌 패널 언마운트)을 유지한다. `CollapsibleContent`에 `keepMounted`를 넣지 않는다. 접힘은 곧 숨김이고, 모든 프로젝트의 행을 상시 마운트하는 DOM 비용을 피한다. 이 동작은 jsdom 컴포넌트 테스트(`sidebar-collapse.test.tsx`)와 브라우저 테스트(`sidebar.browser.tsx`)가 함께 단언한다: 접힌 그룹은 행 링크가 없고, 펼친 그룹만 자기 행을 마운트하며, 다른 프로젝트의 행 링크는 `project`·`session` 파라미터를 모두 가진다. 행 링크 단언은 그룹을 펼친 뒤(또는 선택 프로젝트의 기본 펼침 상태에서) 한다.
  - 컴포넌트 테스트가 `Link`를 렌더하려면 라우터 컨텍스트가 필요하다. jsdom 테스트는 `createMemoryRouter`로, 브라우저 테스트는 `withSidebar` 래퍼가 메모리 라우터로 감싼다(`report-draft.test.tsx`와 같은 방식).
- 기록: 카드 샌드박스에서 브라우저 테스트 기동은 실패한다. `vp test --config apps/agent/vite.browser.config.ts --run apps/agent/app/entry/navigation/sidebar.browser.tsx`의 결과는 Chromium이 `FATAL:base/apple/mach_port_rendezvous_mac.cc:159 — bootstrap_check_in org.chromium.Chromium.MachPortRendezvousServer: Permission denied (1100)`로 죽는 것(SIGTRAP)이었다. macOS 샌드박스(seatbelt)가 Chromium의 Mach 포트 랑데부 서버 부트스트랩 체크인을 막기 때문이다. 최종 브라우저 확인은 사용자 환경에서 한다.

## 진행 중 대화는 모든 프로젝트 그룹에서 선행하고 그룹 헤더가 개수를 배지로 보인다 (2026-11-12)

- 계기: 사이드바가 프로젝트별 그룹으로 재구성된 뒤에도 진행 중(답변 중·보드 실행 중) 대화는 선택 프로젝트의 것만 읽었다. 다른 프로젝트의 대화가 돌고 있어도 그룹에서 먼저 보이지 않고, 배지도 없었다.
- 결정: 실행 상태 조회를 모든 표시 프로젝트로 확장한다. 기존 `projectQueries.running`(`appQueryKeys.project.running`)과 `projectQueries.boards`(`appQueryKeys.project.boards`)의 쿼리 키와 queryFn을 그대로 쓰는 `useAllWorkingSessions(projects)`가 프로젝트마다 `useQueries`로 읽어 `{projectId, answering, boardRunning}`을 돌려주고, `SessionSection`은 새 prop `working: ProjectWorking[]`으로 이를 받는다. 기존의 단일 프로젝트 훅 `useWorkingSessions(projectId)`는 지운다.
  - 각 그룹은 진행 중 대화를 "진행 중" 섹션으로 먼저 보이고 행에 Spinner를 단다(답변 중은 "답변 중", 보드 실행 중은 "보드 실행 중" 스크린 리더 이름). 그룹 헤더는 그 프로젝트의 진행 중 개수를 배지로 보이고(스피너를 함께 담는다, 스크린 리더 이름 "진행 중 {count}개"), 0이면 배지를 두지 않는다.
  - 폴링은 조건부다: `refetchInterval`이 그 프로젝트의 읽기 데이터에 진행 중(`running` 길이, `boards`의 `kanbanActive`)이 있을 때만 2초로 돌고 없으면 끊는다. 그래서 조용한 프로젝트는 SSE 무효화만 따라간다. `project.sessions`·`project.boards`·`project.running` 키를 함께 무효화하는 이벤트 규약은 그대로라 이 조회도 함께 갱신된다.
- 버린 안: running과 boards를 한 엔드포인트로 합쳐 읽기. 키와 무효화 규약을 다시 만들어야 하고, 보드 목록은 다른 화면도 같이 읽는다.
- 기록: 카드 샌드박스에서 `vp test`(apps/agent)는 서버 포트를 여는 세 테스트(`server/serve.test.ts`, `server/launch-project.test.ts`의 "opening the folder on the app", `server/tests/dev-agent-chat-boundary.test.ts`)가 `listen EPERM: operation not permitted`로 실패한다. macOS 샌드박스가 소켓 listen을 막는 탓이고, 이 카드가 바꾼 UI·쿼리 파일의 테스트(`app/entry`, `app/.server` 31개 파일 106 테스트)는 모두 통과한다.

## 사이드바 UI 방향: 모든 프로젝트 그룹과 스티키 헤더, 권한 UI는 프로젝트 설정으로 (2026-11-12)

- 계기: 사이드바의 대화 목록을 프로젝트별 접히는 그룹으로 재구성하는 일(s0–s5 카드)이 끝나 가면서, 이 방향을 결정으로 남긴다. 앞의 네 결정(그룹 재구성, 스티키 헤더, 접힘 유지, 진행 중 선행·배지)이 낱낱의 조치라면 이것은 그 방향의 확정이다.
- 결정: 사이드바는 모든 프로젝트의 대화를 프로젝트별 접히는 그룹으로 보여 주는 방향으로 확정한다.
  - 모든 프로젝트 그룹: `SessionSection`은 선택 프로젝트 하나가 아니라 숨기지 않은 모든 프로젝트를 그룹으로 보여 준다. 데이터는 프로젝트별 기존 쿼리 키를 `useQueries`로 묶어 읽고, 새 엔드포인트는 두지 않는다.
  - 스티키: 프로젝트 그룹 헤더는 목록 스크롤 맨 위에 붙고(`top-0 z-20`), 안쪽 섹션 머리줄(`top-8 z-10`)은 그 아래를 지나간다. 스크롤 중에도 어느 프로젝트의 대화를 보는지 보인다.
  - 진행 중 강조: 진행 중(답변 중·보드 실행 중) 대화는 각 그룹의 "진행 중" 섹션으로 먼저 보이고, 그룹 헤더가 개수를 배지로 보인다. 폴링은 진행 중이 있을 때만 돈다.
  - 권한 UI 이동: 프로젝트 권한 모드(ask/auto/full) 선택은 사이드바가 아니라 설정 대화상자의 권한 페이지(`PermissionSettings`)에서 한다. 사이드바 `ProjectSection`은 프로젝트 선택·폴더 열기·기억 검색 토글·보관하기만 담는다.
  - 프로젝트별 권한 계약 유지: 권한 모드가 어디에 놓이든 계약은 바뀌지 않는다. 모드는 프로젝트에 속하고(`project.permissionMode`), `usePermissionModeMutation`으로 저장해 프로젝트 목록 쿼리를 무효화하며, `full`은 '전체 권한으로 바꿀까요?' 확인 창을 거친다. 도구 호출 승인은 이 모드를 그대로 따른다.
- 근거: 카드 s0–s4의 구현과 테스트(jsdom `sidebar-collapse.test.tsx`, 브라우저 `sidebar.browser.tsx`)와 사용자 확인. 사용자가 여러 저장소를 오가는 쓰임에서 대화가 어느 프로젝트에 있는지 목록에서 바로 보이고 바로 열리는 쪽을 택했다.
- 대체하는 결정: 사이드바에서 "현재 프로젝트 설정(권한 모드, 다른 프로젝트에서 기억 찾기)은 "<프로젝트> 설정"으로 묶는다"(2026-09-15 사이드바 항목) 중 권한 모드 부분. 권한 모드는 이제 설정 대화상자의 권한 페이지에 있고, 사이드바에는 기억 검색 토글과 보관하기가 남는다.

## 사이드바 카드의 저장소 전체 검사와 회귀 기록 (2026-11-12)

- 범위: 이 기록은 s0–s5 사이드바 카드가 끝난 뒤의 저장소 전체 검사(`vp check`)와 테스트(`vp run -r test`) 결과다. 이 카드가 바꾼 파일은 `apps/agent`의 사이드바 UI·쿼리·설정 페이지, `apps/agent/app/locales/ko.po`, 문서다. `packages/memory-agent` 소스는 이 브랜치(base `12b03223`)에서 한 줄도 바꾸지 않았다(`git diff --stat` 20개 파일 전부 apps/agent·docs·잠금 파일).
- `vp check` 결과: **통과, 오류 0**. 처음 실행에서 두 종류의 실패가 있었고 둘 다 환경 탓이었다.
  - `wording(content)` 규칙이 Kiwi 형태소 모델(88 MB)을 받지 못해 unchecked를 보고했다. 카드 샌드박스의 허용 목록에 `release-assets.githubusercontent.com`(GitHub release 자산의 실제 저장소)이 없어서다. 모델을 받아 `node_modules/.cache/wording/kiwi-0.24.1`에 두고(`sha256`은 `lint/wording/check/morphemes.ts`의 기준과 일치 확인) 다시 실행하니 사라졌다. 모델 캐시는 gitignore 대상이라 커밋물에는 없다.
  - React Router 라우트 타입(`app/routes/+types/*`)이 없어 타입 오류가 116개 났다. `react-router typegen`을 한 번 실행하니 사라졌다. 생성물은 `apps/agent/.react-router/`(gitignore) 아래에만 있고 `tsconfig.json`의 `rootDirs`로 해석된다.
  - 부수 정리: `vp check --fix`가 `pnpm-workspace.yaml` 카탈로그의 `'@types/jsdom'`을 큰따옴표로 고쳤다(포맷 규칙).
- 테스트 결과: **1065개 통과, 78개 실패, 5개 건너뜀(209개 파일 중 19개 실패)**. 귀속은 아래와 같고, 78개 전부를 샌드박스 제한(listen 44 + temp 경로 31 + OS 샌드박스 초기화 실패 4·배경 셸 1 — 아래 세 번째 부류)으로 귀속한다. 파일별 개수의 합은 79로 요약보다 하나 많은데, 이는 같은 실패 하나가 로그에 두 블록으로 프린트된 탓이고 실패 수는 요약 줄의 78을 따른다. 실패의 귀속은 이렇다.
  - 샌드박스가 소켓 `listen`을 막아 실패하는 테스트: `listen EPERM: operation not permitted`가 원인인 실패 — `tests/oauth-validation-harness.test.ts`(34), `tests/integrations/mcp.test.ts`(2), `tests/openai-compatible.test.ts`(1), `tests/integrations/kagi.test.ts`(1), `tests/agent-chat-owner-process-recovery.test.ts`(2), `tests/code-skills.test.ts`의 서버를 띄우는 케이스(1), `tests/chunked-password-entry.test.ts`(1), `tests/oauth-account-login.test.ts`의 production callback 2개는 127.0.0.1 callback 서버가 listen에 실패해 `authorizationUrl`이 빈 값이 되어 `TypeError: Invalid URL`로 이어진 것이라 이 부류다(합계 44). 이 샌드박스에서는 loopback(127.0.0.1)이든 0.0.0.0이든 listen 자체가 허용되지 않으므로(앞의 s3 카드 기록과 같은 사유) 사용자 환경에서 다시 본다.
  - `TMPDIR`를 프로젝트 안으로 돌린 탓에 실패하는 테스트(기본 TMPDIR로 단독 실행하면 통과): `tests/file-tools.test.ts`(3), `tests/outside-tools.test.ts`(1), `tests/memory/imports.test.ts`(10), `tests/integrations/skills.test.ts`(3), `tests/integrations/secrets.test.ts`(1), `tests/skill-review.test.ts`(1), `tests/golden/chat.test.ts`(3), `tests/cli/import.test.ts`(1), `tests/workflow/execution.test.ts`(5), `src/kanban/git-worktrees.test.ts`(1), `tests/code-skills.test.ts`의 카드 복사본 케이스 2개. 공통 원인: 목록 도구가 git 소스로 파일을 보는데 `git -C`의 실행이 샌드박스의 temp 경로 제한에 걸리거나(예: golden의 `source: "git", total: 0` — `walk` 기대), 이동한 TMPDIR 아래에 두는 fixture의 git 저장소가 비어 보인다. 기본 TMPDIR에서의 단독 재실행은 나열한 파일마다 전부 통과했다(`oauth-validation-harness`·`chunked-password-entry`는 listen 원인으로 위 부류에 넣는다).
  - 위 두 부류로도 귀속되지 않던 실패 5개(code-skills 4, background-tasks 1)는 같은 파일을 단독으로 다시 돌려 실패 사유를 확정했다. 공통 원인은 이 환경에서 에이전트의 OS 샌드박스 자체가 못 쓰인다는 것이다. `@anthropic-ai/sandbox-runtime`의 `isSupportedPlatform()`과 `checkDependencies()`는 통과하지만 `initialize()`가 `listen EPERM: operation not permitted /tmp/claude/srt-mux-<pid>.sock`으로 죽는다. 샌드박스 런타임이 자기 mux 프록시를 TMPDIR 아래 소켓으로 띄우는데, 이 샌드박스는 unix 소켓 bind도 막는다. 그래서 `runSandboxed`가 `SandboxUnavailable(setup_failed: initialize_failed)`로 실패하고, 권한 모드가 `full`이 아닌 프로젝트의 스크립트 실행은 `io_error: <path> (unknown)`로 보인다.
    - `tests/code-skills.test.ts` 4개: ① "an approved script runs…" — `echo-args` 스크립트 실행이 `io_error`(tag `SandboxUnavailable`), ② "run_skill runs ts skills…" — 같은 원인으로 타임아웃(5초), ③ "a script reaches only its approved hosts…" — 테스트가 띄우는 자체 Node 서버가 `listen EPERM 127.0.0.1`, ④ "a script writes the project, /tmp…" — `write-around`가 `io_error`(tag `SandboxUnavailable`). ①②④는 샌드박스 초기화 실패, ③은 listen 차단 — 모두 환경 제한.
    - `tests/agents/background-tasks.test.ts` 1개: "shell yields before completion…" — 같은 샌드박스 초기화 실패 탓에 배경 sh 작업이 `BackgroundOperationFailed`로 끝나 `finished`를 기다리는 단언이 실패한다. 환경 제한.
    - 의존 대조: 두 파일의 import는 전부 `packages/memory-agent/src`(`tools/approved.ts`, `tools/background.ts`, `shell/*`, `skills/*`)과 테스트 지원 파일이고, 이 브랜치의 `git diff main..HEAD`는 `packages/` 아래 한 줄도 바꾸지 않았다(변경 20개 파일은 전부 apps/agent·docs·잠금 파일). 따라서 이 5개는 브랜치 원인이 아니다. 이 샌드박스에서는 unix 소켓 bind가 막혀 샌드박스를 살릴 방법이 없어, 사용자 환경의 전체 회귀에서 이 5개 자리를 다시 확인하는 것이 최종 확인점이다.
- 결론: 이 브랜치가 바꾼 영역(apps/agent)의 검사와 테스트는 전부 통과했다. 저장소 전체 테스트의 실패 78개는 전부 샌드박스 제한(listen EPERM, temp 경로, OS 샌드박스 초기화 실패)으로 귀속되고, 이 브랜치 변경 파일과 겹치는 것은 하나도 없다. 이 환경에서 전체 회귀 "실패 0"은 만들 수 없다.
- 앱 스위트 재확인: `agent-test-all`(apps/agent 단위 전체)이 42개 파일 134개 테스트를 전부 통과시켰다. 브라우저 테스트(`sidebar.browser.tsx`)는 이 샌드박스가 Chromium 기동을 막아(`bootstrap_check_in … MachPortRendezvousServer: Permission denied`, SIGTRAP) 실행할 수 없고, 사용자 환경에서 돌아야 한다.
- 최종 확인점: 전체 스위트의 최종 확인(`vp run -r test`에서 실패 0)은 listen·unix 소켓·Chromium을 허용하는 사용자 환경에서 한다. 이 기록의 귀속이 맞다면 사용자 환경에서는 78개가 모두 통과로 바뀌어야 하고, 그렇지 않은 실패가 남으면 이 기록의 귀속이 틀린 것이다.
- 검증 방법 기록: `vp check`는 `.agents/skills/vp-check`, 테스트는 `.agents/skills/test-failures-sandboxed`(TMPDIR·CARGO_HOME을 프로젝트 안으로 돌린 사본)로 돌렸다. 단독 재검증은 `run-one-test-default-tmp`·`run-one-verbose` 스킬(같은 파일을 기본 TMPDIR로 다시 돌리고 오류 체인을 보존), 앱 전체는 `agent-test-all` 스킬로 했다. 샌드박스 초기화 실패의 원인은 `sandbox-availability-probe` 스킬로 `SandboxManager`를 직접 호출해 확인했다(플랫폼·의존성 검사는 통과, `initialize()`만 소켓 bind EPERM). 전체 로그는 `node_modules/.vp-tmp/last-test.log`(gitignore 대상)에 남는다.

## 검증 중단 뒤 머지 통합 상태 재확인 (2026-11-14)

- 계기: Goal 레벨 머지 검증 에이전트가 ModelRunError로 두 번 연속 중단해 판정이 NotFinished가 됐다. 불통과가 아니라 판정 부재고, 코드 결함이 확인된 것도 아니어서 s7-verify-reground 카드가 현재 HEAD의 통합 상태를 다시 확인해 검증 재실행의 근거를 남긴다.
- 기준: 카드 브랜치 `ctx/card/7bdb5dd7…/s7-verify-reground`, HEAD `a06ab82e`(Merge main into ctx/goal/7bdb5dd7…), 시작 시 작업 트리 clean(git-status-brief).
- 확인 결과:
  - 충돌 표식 0건: `<<<<<<<`·`=======`·`>>>>>>>` 줄이 저장소 어디에도 없다(검색에 걸린 것은 충돌 감지 코드와 지침 안의 문자열 예시뿐).
  - 목표 산출물 표식 존재: `sidebar.tsx`의 `ProjectSessionGroup`, `app/entry/navigation/sidebar-collapse.test.tsx`, `app/entry/settings/pages/permission.tsx`.
  - 앱 테스트 통과: `agent-test-files`로 apps/agent 테스트 42개 파일 134개 전부 통과. 첫 실행에서 2파일(`server/tests/dev-hmr-api-recovery.test.ts`, `server/tests/dev-agent-chat-boundary.test.ts`)이 `VectorIndexError NativeOwnerFailed(native-incompatible)`로 실패했는데, 이 worktree에 `memory-turbovec.node` 빌드가 없던 환경 문제다(turbovec-build로 애드온을 만든 뒤 전부 통과).
  - vp-check: 이 Goal이 바꾼 9개 파일(sidebar.tsx, sidebar.browser.tsx, sidebar-collapse.test.tsx, index.tsx, queries/project.ts, queries/mutations/project.ts, settings/pages/permission.tsx, settings/settings-dialog.tsx, settings/shared.tsx) 범위 clean, 저장소 전체도 clean.
  - 브라우저 테스트(`sidebar.browser.tsx`)는 이 샌드박스가 Chromium 기동을 막아(`bootstrap_check_in … MachPortRendezvousServer: Permission denied`, SIGTRAP) 실행할 수 없다. 2026-11-12 기록과 같은 환경 제한이고 사용자 환경에서 돈다.
- 환경 복원 기록: 카드 worktree에는 gitignore 대상 환경물이 없어 처음 검사가 환경 오류로 가득했다. ① wording(content)이 Kiwi 형태소 모델(88MB)을 github release에서 받지 못해 unchecked를 냈다(샌드박스가 `github.com:443` 아웃바운드를 막아서다) — 메인 체크아웃의 `node_modules/.cache/wording/kiwi-0.24.1`(104MB)을 worktree로 복사하니 사라져 귀속이 확인됐다. ② `.react-router` 라우트 타입 부재의 TS2307 다수 — `react-router typegen`으로 생성. ③ 위의 네이티브 애드온 빌드. 이 세 가지는 카드 worktree마다 다시 필요하다.
- 수리: `card-S8-findings.md`의 연속 줄 들여쓰기를 포맷 규칙에 맞게 고쳤다(2칸→4칸, 문서 포맷뿐). 검증을 통과한 코드는 재작성하지 않았다.
- 판정: 머지 통합 상태는 정상이고 검증 재실행 요건을 갖췄다. NotFinished는 중단의 결과일 뿐 코드 결함의 증거가 아니다.

## 설정 창은 프로젝트 id만 받고 창 안에서 대상을 바꾼다 (2026-11-15)

- 계기: 설정 창이 열 때 사이드바의 프로젝트 객체를 한 번 받아 닫을 때까지 썼다. 그래서 권한 모드를 바꿔 저장해도 창에는 옛 값이 남아 저장이 안 된 것처럼 보였다. 다른 프로젝트의 MCP·에이전트·권한·Skills·보호 브랜치를 보려면 창을 닫고 사이드바에서 프로젝트를 바꾼 뒤 다시 열어야 했다. 프로젝트가 없으면 전역 설정인 skill 고르기 모델도 보이지 않았다.
- 결정:
  - `openSettingsOverlay`와 `SettingsOverlay`는 프로젝트 객체가 아니라 `projectId`만 받는다. 창이 프로젝트 목록 쿼리에서 그 프로젝트를 읽으므로, 저장 뒤 목록을 다시 읽으면 창의 값도 바로 바뀐다.
  - 창 안에 프로젝트 선택 상자를 둔다. 목록에 프로젝트가 있을 때만 보이고, 고르면 프로젝트별 페이지가 그 프로젝트의 설정을 보인다.
  - skill 고르기 모델은 프로젝트 없이도 보인다.
  - `initialPage`는 모든 설정 페이지를 받는다. 기본값 `"web"`은 `SettingsOverlay`에만 둔다.
- 확인: `settings-dialog.test.tsx`(열린 창이 목록에서 바뀐 권한 모드를 따라가는 것).

## 사이드바에서 프로젝트 고르기를 없애고 프로젝트 헤더에 동작을 둔다 (2026-11-15)

- 계기: 대화 목록이 이미 모든 프로젝트를 그룹으로 보이고 대화 행은 그 프로젝트의 대화를 바로 연다. 그런데 그 위에 프로젝트 콤보박스가 따로 있어, 고르면 목록에서 대화를 누르는 것과 같은 일이 났다. "새 대화" 버튼은 선택된 프로젝트에만 대화를 만들어, 다른 프로젝트에 만들려면 먼저 프로젝트를 골라야 했다. 기억 공유 스위치와 보관 버튼도 선택된 프로젝트의 것만 보였다. 로컬 DB(2026-11-14)에서 목록에 뜨는 프로젝트 19개에 모두 대화가 있고, 외부 에이전트와 직접 하는 대화는 800개 중 4개다.
- 결정:
  - 프로젝트를 "고르는" 화면은 없다. URL의 `project` 값은 열린 대화가 속한 프로젝트로만 남는다.
  - 프로젝트 그룹 헤더가 그 프로젝트의 동작을 가진다. `+`는 그 프로젝트에 새 대화를 만들고(`createSession(projectId)`), `…`(`ProjectMenu`)는 프로젝트 설정, 칸반 보드, 기억 공유, 보관을 연다. 헤더 줄은 접는 트리거와 버튼이 형제라서 `button` 안에 `button`이 들어가지 않는다.
  - 대화가 없는 프로젝트도 그룹이다. 헤더의 `+`가 첫 대화를 만든다.
  - 그룹 헤더의 "사용 중" 배지를 없앴다. 열린 대화의 프로젝트는 저장된 접힘이 없을 때 펼치고 행의 활성 표시에만 쓴다.
  - 보관된 프로젝트는 목록 아래 접히는 구역(`ArchivedProjects`)에서 "보관 해제"한다. 보관 해제만 하고 그 프로젝트로 옮기지는 않는다.
  - 사이드바의 외부 에이전트 새 대화 메뉴를 없앴다. 외부 에이전트와 직접 하는 대화는 열린 대화에서 `/agent <이름>`으로 같은 프로젝트에 만든다.
  - 칸반 보드 줄과 보드 수는 프로젝트 `…` 메뉴로 옮겼다. 실행 중인 보드는 그룹 헤더의 진행 중 배지로 계속 보인다.
  - `useCreateSessionMutation`은 프로젝트를 인자로 받는다.
- 대체하는 결정: "프로젝트 보관 해제·폴더 열기·콤보박스 선택 (2026-10-25)"의 콤보박스, "칸반 보드 목록 접근 경로 (2026-10-21)"의 사이드바 줄, 2026-11-12 "사이드바 UI 방향"의 "사이드바 `ProjectSection`은 …만 담는다".
- 확인: `sidebar-collapse.test.tsx`(헤더의 `+`가 그 프로젝트 id로 `onCreate`를 부르는 것, 대화가 없는 프로젝트도 그룹인 것).

## 프로젝트 그룹 안을 한 목록으로 펴고 처음 8개만 보인다 (2026-11-15)

- 계기: 프로젝트 그룹을 펼치면 그 안이 다시 "진행 중", "대화", "보관함" 세 구역으로 나뉘어 프로젝트 → 구역 → 대화의 세 단이었다. 진행 중인 대화가 없는 것이 보통이라 펼친 그룹마다 "진행 중 0"과 "진행 중인 대화가 없습니다"가 두 줄을 차지했다. 행 수에는 제한이 없어, 로컬 DB(2026-11-14)에서 한 프로젝트가 보관하지 않은 대화 230개를 가졌다(그다음 105개, 54개). 그 그룹을 펼치면 아래 프로젝트들이 화면 밖으로 밀렸다.
- 결정:
  - 그룹 안은 한 목록이다. 진행 중인 대화(답변 중이거나 보드가 도는 대화)가 맨 위에 오고, 나머지가 서버가 준 순서(최근 순)로 이어진다.
  - 처음에는 8개(`firstRows`)까지만 보이고 "N개 더 보기"로 나머지를 편다. 펴면 "접기"가 나온다. 펼침은 저장하지 않으므로 새로 열면 다시 8개다.
  - 진행 중인 대화와 지금 열린 대화는 8개 밖이어도 늘 보인다. "더 보기"가 세는 숨은 수에서도 빠진다.
  - 보관함은 목록 끝의 접히는 한 줄이다. 처음에는 접혀 있다.
  - 작업 위치 필터는 그대로 목록 위에 있고, 필터를 거친 대화에 위 규칙이 적용된다.
- 대체하는 결정: "사이드바 대화 목록: 진행 중인 대화를 맨 위에, 보관함은 아래 칸으로 (2026-11-02)"의 "세 섹션은 같은 급이다"와 "섹션이 비어도 머리말은 남기고 안에 없어요 한 줄을 둔다". "진행 중"·"대화" 섹션과 그 빈 문구는 없다.
- 유지하는 것: 진행 중인 행의 회전 표시, 그룹 헤더의 진행 중 배지와 접혔을 때의 대화 수, 목록 머리줄이 스크롤할 때 붙는 것(sticky), 보관된 행의 복원·원본 삭제 메뉴.
- 하지 않은 것: 서버는 여전히 프로젝트의 모든 대화를 한 번에 준다(`GET /api/sessions?project=`). 화면에서 8개만 그린다. 쪽 나눔을 넣게 되면 "더 보기"가 다음 쪽을 읽게 바꾼다. 8은 화면 높이 900px에서 프로젝트 3–4개가 한 화면에 들어오게 고른 값이고, 바꿀 때는 `firstRows` 한 곳만 고친다.
- 확인: `sidebar-collapse.test.tsx`(처음 8개와 더 보기, 열린 대화가 8개 밖에서도 보이는 것, 진행 중인 대화가 목록 맨 앞인 것), `sidebar.browser.tsx`.

## 판단 대기는 목록에 있는 모든 프로젝트의 것을 모은다 (2026-11-15)

- 계기: 사이드바의 "판단 대기"는 열린 대화의 프로젝트 것만 읽었다. 대화 목록은 모든 프로젝트를 보이는데, 다른 프로젝트의 카드가 사람의 답이나 승인을 기다려도 사이드바에는 표시가 없었다. 그 카드를 가진 보드는 사람이 답할 때까지 그 카드를 진행하지 못한다. 프로젝트를 고르는 화면이 없어진 뒤(위 "사이드바에서 프로젝트 고르기를 없애고…")에는 이 줄이 한 프로젝트에 묶일 까닭도 없다.
- 결정:
  - `DecisionInbox`는 프로젝트 목록(`projects`)을 받고, `useAllWaitingDecisions`가 목록의 모든 프로젝트의 `decisions`와 `boards`를 프로젝트별 쿼리 키 그대로 읽는다. 서버 이벤트는 그대로 그 프로젝트의 키만 무효화한다.
  - 배지는 모든 프로젝트의 판단 수와 승인 대기 수를 더한다. Sheet는 기다리는 것이 있는 프로젝트만 보이고, 둘 이상이면 프로젝트 이름을 머리줄로 둔다.
  - 프로젝트 하나의 항목은 `ProjectWaitingList`가 그린다. 승인 요청이 프로젝트에 묶인 훅이라 프로젝트마다 컴포넌트를 두어 훅이 반복문 안에서 불리지 않는다.
  - "카드 보기"는 `onOpenCard(projectId, sessionId, cardId)`로 그 카드가 속한 프로젝트의 대화를 연다.
  - 프로젝트가 하나도 없어도 줄은 있고 개수는 0이다.
- 버린 안: 모든 프로젝트의 판단을 한 번에 주는 서버 엔드포인트. 프로젝트별 캐시 키와 이벤트 무효화를 다시 만들어야 해서 2026-11-12에 같은 까닭으로 버린 안이다.
- 늘어나는 것: 프로젝트 수만큼의 `decisions` 요청. `boards`는 진행 중 표시가 이미 모든 프로젝트에 대해 읽는 같은 키라 요청이 늘지 않는다. 프로젝트가 수십 개로 늘면 서버가 프로젝트별로 묶어 주는 읽기를 다시 따져 보고, 그때도 쿼리 키는 프로젝트별로 둔다.
- 확인: `decision-inbox.test.tsx`(두 프로젝트의 판단 수를 더한 배지).

## 모델은 대화마다 둔다 (2026-11-14)

- 계기: 모델 선택이 앱 전체에 하나(`config.json`의 `provider`·`model`·`reasoningEffort`)라서, 한 대화에서 모델을 바꾸면 다른 모든 대화의 다음 답도 그 모델로 나왔다. 사용자가 2026-11-14에 "모델은 대화마다 둔다"고 정했다.
- 결정:
  - 저장: `sessions.model_selection TEXT`에 `ModelSelection`을 JSON으로 적는다. `NULL`은 자기 모델이 없고 앱의 기본 선택을 따른다는 뜻이다. 옛 대화는 모두 `NULL`이고, 채우는 migration은 두지 않는다.
  - 읽기: 적힌 값이 지금의 `ModelSelection` 스키마로 읽히지 않으면 `null`로 읽는다. 대화 목록 전체가 한 행 때문에 실패하지 않는다.
  - 대화의 run, `/compact`, 컨텍스트 사용량이 쓸 모델의 순서: 칸반 보드가 도는 대화면 계획자 모델 → 대화의 자기 모델 → 앱의 기본 선택.
  - 생성: 화면이 만드는 대화(`POST /api/sessions`)만 그때의 기본 선택을 자기 것으로 가지고 시작한다. 그 뒤에 기본 선택이 바뀌어도 그 대화는 바뀌지 않는다. 외부 에이전트 대화와 그 밖의 생성 경로(가져오기, 칸반 카드, 서브에이전트, ACP)는 `NULL`로 시작한다.
  - 변경: `POST /api/sessions/:session/model`은 그 대화를 쥔 탭만 한다(다른 탭이면 423 `session_in_use`). 답변 중에도 바꿀 수 있고 다음 run부터 쓰인다. 전역 선택과 같다.
  - 확인: 바꿀 때 그 공급자(호환이면 그 엔드포인트 계정)가 그 모델과 추론 단계를 목록에 가지고 있는지 `ActiveProvider.checked`로 확인한다. 역할 모델을 저장할 때의 확인(`chooseFor`)과 같은 확인이다. `null`을 보내면 자기 모델을 지운다.
- 대체하는 결정: "OpenAI 호환 엔드포인트의 계정화 (2026-10-18)"의 "모델 선택은 기존 전역 `provider`·`model`을 유지한다" 중 대화의 run에 관한 부분. 전역 선택은 새 대화의 시작값이자 자기 모델이 없는 대화의 기본값으로 남는다.
- 그대로인 것: 역할 모델(`plannerModel` 등)과 칸반 카드의 모델, 대화 밖의 일(요약, 해석, BTW, 제보, 이미지 생성)이 쓰는 모델, 계정 선택(구독 공급자의 계정은 그 공급자의 선택된 프로필이다). 화면의 선택기는 따로 만든다.
- 확인: `tests/sessions/model.test.ts`(저장과 조회, `setModel`, 읽히지 않는 값), `tests/provider-contracts.test.ts`(`checked`).

## 채팅에 헤더를 두고 입력창 아래줄에서 모델·추론·권한을 고른다 (2026-11-15)

- 계기: 채팅 화면에서 어떤 모델과 권한으로 보내는지 보이지 않았다. 모델과 추론 강도는 사이드바 맨 위 접힌 패널을 펴야 나왔고, 권한 모드는 설정 창의 권한 페이지에만 있었다. 대화 제목은 사이드바에서만 보였고, BTW와 Work Trace를 여는 버튼은 화면 오른쪽 위에 `fixed`로 떠 있었다(Work Trace 버튼은 이름도 없었다). 모델을 대화마다 두기로 한 결정(위 "모델은 대화마다 둔다 (2026-11-14)")을 화면에 올린다.
- 결정:
  - 이 대화가 쓸 모델은 대화의 자기 모델이고, 없으면 앱의 기본 선택이다.
  - 입력창 아래줄의 모델 선택기는 지금 모델을 보이고, 바꾸면 `POST /api/sessions/:session/model`로 이 대화에만 저장한다. 앱의 기본 선택은 건드리지 않는다.
  - `/model`과 `/effort`도 이 대화의 모델을 바꾼다. `/model`의 목록은 지금 모델의 출처(공급자, 호환이면 그 엔드포인트 계정)의 모델들이다.
  - 외부 에이전트와 직접 하는 대화에는 모델 선택기를 그리지 않는다.
  - 권한 모드는 프로젝트의 값이다. 아래줄의 선택기는 설정의 권한 페이지와 같은 `PermissionModeSelect`로 같은 값을 같은 방식으로 바꾼다(전체 권한은 확인 창을 거친다).
  - 앱의 기본 선택(새 대화의 시작값)은 계정 관리 Sheet의 "새 대화의 기본 모델"에서 바꾼다. 사이드바 맨 위의 모델 패널은 없앤다.
  - 채팅 위에 헤더(`ChatHeader`)를 둔다: 대화 제목, 프로젝트 이름, 끝에 BTW와 Work Trace 버튼. 사이드바가 접혔거나 좁은 화면이면 펼치기 버튼 자리를 비운다. 떠 있던 두 버튼은 헤더로 들어오고 Work Trace 버튼에 `title`을 준다.
- 대체하는 결정: "사이드바 하단 계정 전환기 (2026-10-12)"의 "위쪽 패널은 모델 설정만 둔다", "프로필·프로젝트 사이드바 접힘과 계정 관리 (2026-10-12)"의 접힌 프로필 표시(`공급자 / 모델`과 연결 이상 상태). 연결 상태는 사이드바 아래 계정 전환기가 보이고, 연결 오류를 거기에 표시하는 일은 따로 다룬다.
- 그대로인 것: BTW의 기능(없앨지는 미정, 버튼 자리만 옮겼다), 사이드바 아래의 계정 전환기.

## 설정 메뉴를 다시 묶고, 테마·제보·프로젝트 개선의 자리를 옮긴다 (2026-11-15)

- 계기: 사이드바 헤더에 앱 이름 옆 아이콘이 넷(제보, 테마, 설정, 접기)이었다. 제보 화면은 문제가 났을 때만 쓰고(로컬 DB의 `report_sessions`는 2행), 테마는 한 번 정하면 거의 바꾸지 않는데 둘 다 늘 자리를 차지했다. 제보 아이콘은 잘못 누르면 제보용 대화 행이 하나 생기고, 제보 화면의 "앱으로 돌아가기"는 `/`로 가서 보던 대화를 잃었다. 설정 창의 왼쪽 메뉴는 다섯 묶음 12쪽이었고, 한 쪽짜리 묶음이 셋("실행", "개선", "지침")이었으며, 프로젝트마다 다른 쪽과 앱 전체의 쪽이 섞여 있었다. "프로젝트 개선"은 저장되는 설정값이 없는 실행 화면(찾기·중지 버튼과 보고서)이었다. 사용자가 2026-11-14에 두 가지를 정했다: 제보 아이콘을 헤더에서 뺀다. 프로젝트 개선은 설정에서 빼 프로젝트 `…` 메뉴로 옮긴다.
- 결정:
  - 메뉴 묶음과 쪽: 일반(일반, 긴 대화) / 도구(웹 검색, 이미지 생성) / 기억(기억 범위, 대화 가져오기, 임베딩) / 프로젝트(권한, MCP 서버, 외부 에이전트, Skills) / 실행(칸반 실행). 처음 열리는 쪽은 "일반"이다.
  - "일반"은 새 쪽이다. 화면 테마(`ThemeField`)와 문제 제보 화면으로 가는 링크가 있다. 링크는 설정을 연 때의 프로젝트와 대화를 싣는다.
  - 프로젝트 고르는 줄과 폴더가 없어진 프로젝트의 안내는 "프로젝트" 묶음의 쪽과 "칸반 실행"에서만 보인다. 앱 전체의 쪽에서는 보이지 않는다.
  - 프로젝트 개선은 설정 메뉴에서 빠지고, 프로젝트 `…` 메뉴의 "프로젝트 개선"이 자기 창(`openImprovementsOverlay`)으로 연다. 내용은 그대로이고 열린 프로젝트 전부를 본다.
  - 사이드바 헤더에는 앱 이름, 설정, 접기만 남는다. 테마를 화면에 적용하는 일은 `ThemeSync`가 맡아 설정 창이 닫혀 있어도 저장된 테마와 시스템 테마 변경을 따른다. 제보 화면으로 가는 길은 `/report` 명령과 설정 "일반"의 링크다.
  - 제보 화면의 "앱으로 돌아가기"는 주소의 `project`·`session`을 이어 가서 보던 대화로 돌아간다. 서버가 그리는 첫 화면은 `/`이고 브라우저가 넘겨받은 뒤 바뀌어 hydration이 어긋나지 않는다.
- 대체하는 결정: "설정 창 구성 (2026-09-17)"의 왼쪽 메뉴 묶음, "동작 개선 실험을 열린 프로젝트 개선으로 전환 (2026-10-20)"에서 개선 화면의 자리(설정 안이 아니라 프로젝트 메뉴의 창).
- 그대로인 것: 각 쪽의 본문, 프로젝트 개선 화면의 내용과 동작, 제보 화면의 나머지, 첫 화면을 그리기 전에 테마를 적용하는 스크립트.

## 프로젝트 보드는 사람을 기다리는 대화를 펼쳐 보인다 (2026-11-15)

- 계기: 사람이 손을 써야 하는 상태가 모두 처음에 접혀 있는 "대화 순서와 상태" 패널 안에 있었다. 보드 루프 멈춤과 "다시 시작", "자동 Plan 작성 멈춤", 일시 중지가 그렇다. 머리줄에는 수 넷만 있어서 보드를 열어도 보드가 멈췄는지 알 수 없었다. Plan 작성자가 다시 짜지 않은 "확인 필요 카드"는 프로젝트 보드에 없었다. Goal 수준 판단(카드 id `@goal`: 보호 브랜치 merge, 사용자 브랜치 merge 충돌)은 "판단 대기" 수에는 들어가지만 어느 카드의 패널에도 나오지 않아 프로젝트 보드 어디에서도 답할 수 없었다.
- 결정: 사람을 기다리는 대화가 있으면 패널을 펼쳐서 연다. 판단은 `needsUser`가 한다(루프가 Healthy가 아님, 자동 Plan 작성 멈춤, Goal 일시 중지, 확인 필요 카드, Goal 수준 판단). 사용자가 패널을 접거나 펴면 그 뒤로는 그 선택을 따르고, 보드를 닫으면 선택을 잊는다. 버튼에는 그런 대화의 수("확인할 대화")를 붙인다. Goal 수준 판단은 그 대화 줄에서 `DecisionPrompt`로 답한다. "카드 추가"는 머리줄에 둔다(대화가 하나면 버튼, 여럿이면 대화를 고르는 메뉴). "자동 Plan 작성 멈춤"과 "확인 필요 카드" 배지는 `board-surface.tsx` 한 곳에서 정의하고 세션 보드와 프로젝트 보드가 함께 쓴다.
- 바뀐 기록: "칸반 보드 화면을 덜어낸다 (2026-10-31)"의 "접이식 패널은 동작 줄 오른쪽 버튼으로 연다"는 그대로이고, 처음 열림 상태만 바뀐다.

## 카드 패널: 바로 거절, 의존 카드 고르기, 드문 항목 접기 (2026-11-15)

- 계기: 승인을 기다리는 카드를 거절하려면 "편집", "카드 취소", 확인의 세 단계를 거쳤고 승인은 버튼 하나였다. 편집기의 의존 카드는 카드 id를 쉼표로 손으로 적었는데, 로컬 DB의 카드 161장 가운데 126장이 의존 카드를 가진다. 경계, 위험, 필요한 근거, 사람 판단은 늘 펼쳐져 있었지만 같은 DB에서 위험을 적은 카드가 2장이고 나머지 셋은 0장이라, 자주 쓰는 네 항목(제목, 설명, 의존 카드, 완료 조건)이 그만큼 밀렸다. 카드가 몇 번 실패하고 다시 짜였는지는 서버가 이미 주는데 화면에 없었다.
- 결정: 승인 블록에 "거절"을 둔다. 확인을 한 번 거쳐 카드 취소와 같은 요청(`BoardEdit.CancelCard`)을 보낸다. 의존 카드는 같은 Plan의 카드를 토글로 고른다(자기 자신은 뺀다. Plan에 없는 id가 이미 있으면 id 그대로 보여 지울 수 있게 한다). 네 항목은 "추가 조건"에 접고, 값이 있는 카드는 펼쳐서 연다. 카드 상세의 "실행 기록"은 연속 실패, Plan 재작성, 충돌 해결 횟수가 하나라도 0이 아닐 때만 보인다.
- 버린 안: 검색되는 Combobox. 같은 Plan의 카드가 많아야 20장 남짓이라 토글 목록으로 충분하다.

## Goal의 merge 결과는 보드 머리줄에 보인다 (2026-11-15)

- 계기: Goal이 끝나면 사용자 브랜치로 merge되거나 PR이 되는데, 그 결과가 세션 보드의 접힌 패널 안 글자 한 줄에만 있었고 프로젝트 보드에는 없었다. PR 주소는 `PR을 만듦: https://…`라는 글자여서 누를 수 없었다. 검증 실패, push 실패, PR 생성 실패, 충돌로 멈춤도 같은 자리에 글자로만 나왔다. 로컬 DB에는 `PullRequestFailed`인 Goal이 하나 있다.
- 결정: merge가 시작된 Goal은 세션 보드 머리줄과 프로젝트 보드 대화 줄에 상태 배지를 둔다(`GoalMergeStatus`, Goal 스케줄 패널의 첫 줄도 같은 배지를 쓴다). 실패(검증 실패, PR 만들다 멈춤, push·PR 생성 실패, 자동 merge 중단)는 빨간 배지다. 프로젝트 보드는 merge가 실패한 대화를 사람을 기다리는 대화로 세고 상태 패널을 펼쳐 연다. 만들어진 PR의 주소가 `https://`로 시작할 때만 "PR 열기" 링크로 그리고, 아니면 주소를 글자로 보인다. 문구와 배지 색은 `board/goal-merge.tsx` 한 곳에 있다.
- 남은 것: 칸반이 끝나 활성 보드가 아니게 되면 `/api/sessions/:session/kanban`이 `{ active: false }`를 주어 배지도 나오지 않는다. 끝난 뒤에도 결과를 보이려면 서버가 마지막 merge 상태를 실어 주어야 한다. 별도로 다룬다.

## 카드 패널은 보드 옆 칸이다 (2026-11-15)

- 계기: 사용자 결정(2026-11-15). 카드 패널이 보드 Sheet 위에 겹쳐 뜨는 두 번째 Sheet여서 배경이 보드를 가렸고, 다른 카드를 보려면 패널을 닫고 다시 눌러야 했고, 패널이 포커스를 가져가 보드의 키보드 이동이 끊겼다.
- 결정: 패널은 보드와 같은 줄의 오른쪽 칸이다(`aside`, 폭 24rem). 보드는 남은 폭에서 그대로 보이고 움직인다. 카드를 누르면 패널의 내용이 바뀌고 포커스는 보드의 카드에 남는다. 열린 카드는 보드에서 테두리로 표시한다. 좁은 화면(`sm` 미만)에서는 패널이 폭 전체를 쓰고 보드는 가려진다. Esc는 카드를 집고 있으면 카드를 되돌리고, 아니면 열린 패널을 먼저 닫고, 둘 다 아니면 보드를 닫는다. 패널은 Sheet 부품을 쓰지 않는다. 보드 Sheet의 제목과 섞이지 않게 일반 요소로 그린다.
- 바뀐 기록: "칸반 보드 화면 (2026-10-18)"의 "카드 상세·편집·판단 응답은 오른쪽 peek Sheet(`?card=…`)에서 하고 Esc로 닫는다". 패널은 이제 Sheet가 아니고, URL의 `card`, `boardCard` 값은 그대로다.

## 카드 작업 폴더는 카드 패널이 따로 읽어 보인다 (2026-11-15)

- 계기: 사용자 결정(2026-11-15). 판단 요청의 문구가 "카드 작업 폴더에 실제로 반영됐는지 확인해 주십시오", "카드 작업 폴더에 merge가 진행 중인 채로 남아 있습니다"처럼 그 폴더를 보라고 하는데, 그 폴더가 어디인지와 카드의 브랜치 이름이 화면에도 API에도 없었다. 사용자는 `~/.context-generactive-agent-worktrees/<Goal id>/<카드 id>`라는 규칙을 알고 Goal id를 따로 찾아야 했다. 로컬 DB의 판단 요청 49건 가운데 16건이 폴더를 봐야 답할 수 있는 종류다.
- 결정: 읽기 하나를 따로 둔다(`GET /api/sessions/:session/kanban/cards/:card/folder`, 서버는 `KanbanBoardActions.cardFolder`). 카드 패널이 열려 있고 카드가 시작했지만 끝나지 않았을 때(in_progress, verify, human_decision, blocked)만 읽어 "작업 폴더"와 "브랜치"로 보인다. 판단 내용(`DecisionKind`)과 보드 전체 읽기(`/kanban`), 제보 묶음에는 경로를 넣지 않는다. 폴더가 지금 없으면 null이다. 차례 실행 모드는 폴더가 프로젝트 폴더이고 브랜치는 없다. 브랜치 이름 함수(`goalBranchName`, `cardBranchFolder`, `cardBranchName`)는 서버가 같은 이름을 쓰도록 `kanban/worktree.ts`로 옮겼다.
- 버린 안: `KanbanCardView`에 경로를 넣기. 보드를 읽을 때마다 카드 수만큼 git이 돈다. `DecisionKind`에 경로를 넣기. 판단 내용에 경로를 넣지 않는 기존 설계와 어긋난다.
- 남은 것: `cardFolder`는 폴더를 찾지 못한 까닭을 구분하지 않는다. git이 실패해도 폴더 없음으로 답하고 화면에는 항목이 나오지 않을 뿐이다.

## 모델이 그린 그림은 결과를 기록하는 node에 묶는다 (2026-11-15)

- 계기: `write_file`/`edit_file`이 `.svg`를 쓰면 서버가 그림을 첨부로 저장하지만, 그 첨부는 어디에도 묶이지 않았다. 첨부 정리는 묶이지 않은 첨부를 만든 시각과 상관없이 지우고, 정리는 앱이 시작할 때마다 돈다. 그래서 앱을 다시 시작하면 대화에 남아 있던 그림이 사라졌다. 도구 결과 기록에는 `preview.attachmentId`가 남아 있는데 그 id의 파일이 없었다. 2026-09-16의 "그때 그린 그림이 남아야 한다"가 지켜지지 않았다.
- 결정: 도구 결과를 기록하는 `tool_result` node에 그 결과가 가리키는 그림을 `node_attachments`로 묶는다(`Attachments.linkStored`). 같은 transaction 안에서 node를 적은 바로 뒤에 묶는다. 그림 id는 결과의 `preview.attachmentId`에서 읽는다(`picturesIn`). 대화를 지우면 그 node의 연결이 지워지고, 그 뒤 정리가 그림을 지운다. 정리 조건은 그대로다.
- 모델에 보내는 대화 기록은 바뀌지 않는다. 첨부를 읽어 기록에 붙이는 곳(`forNode`)은 사용자 node에만 불리기 때문이다.
- 남는 틈: 그림을 저장한 때부터 결과 node를 적는 step이 끝날 때까지는 그림이 묶이지 않는다. 그 사이에 다른 대화의 삭제가 정리를 돌리면 그 그림은 지워진다. 그때 기록은 실패하지 않고(묶는 SQL은 없는 그림을 건너뛴다) 그림만 없다.
- 하지 않은 것: 이미 지워진 그림은 되살리지 못한다.

## 칸반 보드는 본문 영역의 보기다 (2026-11-15)

- 계기: 사용자 결정(2026-11-15). 한 대화의 보드와 프로젝트 보드가 화면 전체를 덮는 Sheet로 열려서, 보드를 연 동안 사이드바가 가려지고 다른 대화로 가려면 보드를 닫아야 했다. 채팅 쪽 패널(Work Trace 등)도 함께 볼 수 없었다. 칸반으로 실행하는 동안에는 보드가 주된 화면이다.
- 결정: 두 보드는 `App`이 사이드바 옆 본문 영역(`SidebarInset`)에 그린다. 틀은 `BoardFrame`이 맡는다(제목 줄, 도구, "보드 닫기" 버튼, 상태 머리). 보드가 열려도 대화 화면은 언마운트하지 않고 숨기기만 해서 대화의 lease, 실행, 쓰던 글이 유지된다. Esc는 열린 카드 패널(과 "카드 추가" 폼)만 닫고, 보드는 "보드 닫기" 버튼이나 브라우저의 뒤로 가기로 닫는다. URL(`board`, `card`, `boards`, `boardCard`)은 그대로다. 세션 보드는 `SessionBoard`가 보드를 스스로 읽고, `App`이 그 대화의 lease를 알 수 없으므로 `disabled`를 받지 않는다. 다른 창이 그 대화를 쓰고 있으면 서버가 `session_in_use`로 거절하고 보드가 알림으로 보인다. 프로젝트 보드가 이미 이렇게 한다. 세션 보드의 단축키 버튼도 프로젝트 보드처럼 제목 줄로 옮겼다.
- 바뀐 기록: "칸반 보드 화면 (2026-10-18)"의 "보드는 전체 폭 Sheet로 연다"와, 같은 항목에서 Base UI Dialog popup이 화살표 키 전파를 막으므로 보드가 집은 카드의 화살표 키를 document로 넘긴다는 처리. 보드가 Dialog 안에 있지 않으므로 키가 document까지 바로 가고, 다시 보내면 키 한 번에 카드가 두 칸 움직여서 `KanbanBoard`의 전달 코드를 지웠다.
- 그대로인 것: `BoardSurface`와 카드 패널(`CardPeek`), 보드의 열과 카드, `WorkTracePanel`·`BtwPanel`(지금처럼 Sheet로 뜬다), 사이드바의 대화 링크(보드를 연 채로 대화를 누르면 보드가 닫히고 그 대화가 열린다).

## BTW 곁질문을 없앤다 (2026-11-16)

- 계기: BTW는 열린 대화 옆에서 따로 묻는 패널이었다. 사용자는 다른 대화에서 묻는 것과 다르지 않다고 보았다. 화면과 서버에 따로 유지하는 코드가 1,600줄쯤 있었다.
- 결정: BTW의 패널과 헤더 버튼, `/api/sessions/:session/btw`와 `/api/btw/:thread` 경로, `BtwChat`·`BtwThreads` 서비스, 그 테스트를 지운다.
  - DB의 `btw_threads`, `btw_thread_messages`, `btw_attachments` 표도 지운다. 앱이 DB를 열 때 migration step 하나가 지운다. 저장되어 있던 BTW 스레드는 함께 사라지고 되살릴 수 없다. 사용자가 정했다.
  - 표를 만들고 옮기던 옛 migration step은 그대로 둔다. 옛 DB가 지금 판으로 올라오는 길이다.
  - 첨부 정리는 `btw_attachments`를 더 보지 않는다. BTW 메시지에만 붙어 있던 이미지는 다음 정리에서 지워진다.

## 생성한 이미지는 대화에 도구 호출과 결과로 적는다 (2026-11-16)

- 계기: 만든 이미지가 입력창 위에 한 번 보일 뿐 대화 기록에 들어가지 않았고, 어디에도 묶이지 않아 앱을 다시 시작하면 지워졌다. 설계는 `docs/designs/image-generation-in-conversation.md`에 있다.
- 결정: 사용자가 방법 A를 골랐다. 서버가 사용자가 쓴 글 그대로 이미지를 만들고(`POST /api/sessions/:session/images`), 대화에 사용자 메시지, `generate_image` 도구 호출, 도구 결과 세 메시지를 적는다. 모델은 부르지 않는다. `ImageMediaWorkflow`와 승인 흐름은 그대로다.
  - 그림은 결과를 기록하는 node에 묶어 첨부 정리가 지우지 않는다.
  - 프롬프트는 사용자 node로 남아 기억에 들어간다.
  - 다음 턴의 모델은 그림을 보지 못한다. 결과는 글자다.
  - 생성은 run이 아니다. 생성하는 동안 대화를 점유하지 않고, 기록하는 짧은 동안만 run이 시작되지 못하게 한다(`liveRuns.writing`). 그 사이 시작한 run이 있으면 끝나기를 기다렸다가 적는다.
  - 기록은 요청이 끊겨도 끝까지 간다. 이미 돈을 낸 그림이기 때문이다.
- 버린 안: 방법 B(모델이 도구로 부른다). 모델이 프롬프트를 다시 쓰고, 새 승인 종류가 필요하다.
- 버린 안: 생성하는 동안 대화를 run처럼 점유하기. 없는 run이 화면에 답변 중으로 보인다.
- 화면과 옛 경로:
  - 화면은 새 경로를 부르고, 끝나면 대화를 다시 읽는다. 그림은 `generate_image` 도구 카드 아래에 보인다. 입력창 위에 그림을 보이던 자리와 옛 경로 `POST /api/media/image`는 없앴다.
  - 만드는 동안에는 메시지를 보내지 못한다. 진행 줄은 입력창 위에 그대로 있다.
  - 기록은 한 transaction이다.
- 남은 것: 이미지를 붙인 요청, 키 유무 표시, 설정이 꺼졌을 때 버튼 숨기기, 다른 탭이 생성을 바로 따라오게 하기. 이미지를 만든 대화의 다음 요청을 OpenAI와 Anthropic이 받는지는 실제 호출로 확인해야 한다.

## 보드가 시작한 작업은 서버 재시작 때 끝난다 (2026-11-16)

- 계기: 서버가 재시작될 때 칸반 보드의 outcome 검증 작업 하나가 도구 호출 도중에 멈췄고, `blocked`로 남았다. 보드는 검증을 새 작업으로 다시 돌렸고 Goal은 완료됐다. 그런데 남은 작업이 새 Goal 전환을 `execution_outstanding`으로 계속 막았다. 사용자는 보드가 시작한 작업을 재개·보관·취소할 수 없어서 풀 길이 없었다.
- 결정: 서버 재시작 복구는 보드가 시작한 작업(`parent_run_id`가 `kanban:`으로 시작)을 `failed`로 끝낸다. 보드의 일을 다시 돌리는 것은 보드뿐이고, 그때는 새 작업을 만든다. 채팅이 시작한 작업은 전처럼 `resumable`·`blocked`·`interrupted`로 남는다.
  - 이미 이렇게 남은 작업은 앱이 DB를 열 때 migration step 하나가 `failed`로 바꾼다. 사용자가 정했다.

## 작업의 끝은 띄운 쪽이 정한 방식으로 알린다 (2026-11-17)

- 계기: 칸반 보드가 돌던 대화에서 대화가 띄운 백그라운드 작업이 11:38에 끝났는데, 사용자가 메시지를 보낸 11:51 run에야 모델에 전달됐다. 보드 세션의 follow-up은 보드 attention이 없으면 바로 끝나서 알림을 보지 않았다. 사용자: 칸반 보드의 알림과 대화의 알림은 다른 개념이다. 나눈 다음 보드가 그 개념을 쓰게 한다.
- 결정: 작업의 끝을 어떻게 알릴지(`delivery`)는 작업을 띄울 때 정해 작업과 함께 둔다(`background_tasks.delivery`, `work_tasks.delivery`).
  - `wake`: 대화에 아무것도 돌지 않으면 다음 run을 시작한다. 대화 run이 띄운 작업이다. 모델은 run 안에서만 끝을 들을 수 있다.
  - `next_run`: 어차피 시작하는 다음 run을 기다린다. 보드 run이 띄운 작업이다. 보드 루프는 카드를 직접 따라가고, 판단이 필요할 때만 attention으로 모델을 부른다.
  - 어느 쪽이든 run은 찾은 끝을 모두 전달한다. run 안에서 결과를 기다려 받은 끝(`waitResult`)은 다시 알리지 않는다.
  - 기존 행은 앱이 DB를 열 때 migration step 하나가 `parent_run_id`로 채운다.
- 결정: follow-up은 기다리는 이유를 모아(`AutomaticRun`: `board` | `notifications`) 하나를 고른다. 보드 attention이 먼저다. 보드 루프가 planner의 답을 기다리기 때문이다. 두 이유는 받는 쪽이 달라 한 run으로 합치지 않는다. 그 run이 끝나면 세션이 다시 깨어 남은 쪽이 시작한다.
- 버린 안: 연달아 끝난 작업을 시간 창으로 묶어 한 번만 깨우기. 사용자가 필요한지 확신하지 않았다. run이 시작될 때 쌓여 있던 끝은 지금도 한 메시지로 함께 간다.
- 남은 것: 모델이 작업을 띄울 때 `delivery`를 직접 고르는 도구 인자. 지금은 띄운 run의 종류로 정한다.

## Goal은 맞춘 뒤에 맡긴다 (2026-11-18)

- 계기: 이 앱으로 Goal을 몇 개 돌린 사용자가 결과물의 질이 낮다는 말을 들었다. 지적은 Goal이 너무 크다는 것이었다. 사용자는 원인을 더 봤다. 원하는 것을 명확히 정하지 않았고, 같은 말을 같은 뜻으로 쓰는지 확인하지 않았고, 모르는 단어를 조사하지 않았다.
  - 실제 DB의 Goal 9개: outcome 4~8개, 카드 5~25개. 가장 큰 Goal은 문장 840자, outcome 8개, 제약 12개, 카드 25개였고 Goal을 10번, Plan을 38번 고친 뒤 `blocked`로 끝났다.
- 결정: 카드 에이전트와 카드 검증자는 카드와 함께 그 카드가 속한 Goal을 읽는다(문장, 제약, non-goal, 가정). 전에는 카드의 제목, 설명, 완료 조건, 예상 파일, 규칙만 받아서 카드마다 같은 말을 다르게 읽을 수 있었다. Goal은 세션의 지금 Goal을 읽으므로 계약(`CardAgentRun`, `CardVerification`)은 그대로다. Goal을 읽지 못해도 카드는 돈다.
- 결정: 낱말의 뜻은 프로젝트마다 목록 하나에 둔다(`project_terms`, `projects/terms.ts`의 `ProjectTerms`). 사용자가 정했다: 같은 프로젝트라면 Goal을 넘어 이어 쓴다.
  - 한 줄은 용어, 뜻, 뜻을 찾은 곳(`user` | `code` | `document` | `web`), 그것을 보여 주는 것(사용자의 말, 파일 경로, URL)이다. 추정은 찾은 곳이 아니다. 뜻을 찾지 못한 낱말은 목록에 적지 않고 사용자에게 묻는다.
  - 채팅 run이 `save_project_terms`로 적는다. 그 프로젝트의 모든 run은 목록을 system 프롬프트 끝에 받고 시작한다. 카드 에이전트와 검증자도 받지만 고치지는 못한다. 프로젝트 명령 목록(`project_commands`)과 같은 모양이다.
  - 대소문자만 다른 낱말은 같은 용어다. 상한은 80개다. 목록 전체를 run마다 보내기 때문이다.
- 남은 것: 용어 목록을 사용자가 직접 보고 고치는 화면. 지금은 대화에 말해서 고친다.
- 결정: Goal 모드는 맞춘 뒤에 맡긴다. 사용자가 정했다: 맞출 것을 먼저 정리하고 명확히 한 뒤에 믿고 맡긴다.
  - 전에는 Plan 작성자가 한 run에서 Goal과 Plan을 저장하면 run이 끝날 때 owner가 Plan을 승인하고 보드를 시작했다. 지시문도 "정말 막는 질문만 하라"였다. 사용자가 Goal을 볼 틈이 없었다.
  - 지금은 Goal을 처음 저장한 run이 보드를 시작하지 않는다. 그 run은 draft Goal만 저장하고, 이해한 Goal, outcome, 뺀 것, 가정, 저장한 용어, outcome을 바꿀 질문을 사용자에게 말한다. 사용자가 답하면 다음 run이 답을 Goal에 적고 ready Plan을 저장하며, 그 run이 끝날 때 보드가 시작한다. Plan은 전처럼 승인받지 않는다.
  - 서버가 확인하는 조건: 끝난 run이 사용자의 턴으로 시작했고 그때 지금 Goal(instance)이 이미 있었다. Goal에 막는 질문이 없다. 지금 Goal의 ready Plan이 있다. 조건을 Goal 버전이 아니라 instance로 본 것은, 답을 Goal에 적으면 버전이 올라가서 버전으로 보면 매번 한 번 더 물어야 하기 때문이다. 답이 Goal을 사용자가 못 본 모양으로 바꿨을 때 한 번 더 묻는 것은 지시문이 맡는다.
  - 답했다는 기록은 메모리에만 둔다(`goalsUserAnswered`). 서버를 재시작하면 사라지고, 사용자의 다음 턴이 다시 만든다. 그동안 보드는 시작하지 않는다.
- 결정: Goal 하나는 따로 끝내고 검증할 수 있는 결과 하나다. 요청에 그런 결과가 여럿이면 Plan 작성자가 사용자에게 알리고 첫 결과만 이 Goal로 정하며, 나머지는 뒤 Goal이 맡을 non-goal로 적는다. outcome 수나 카드 수의 상한은 두지 않는다. 숫자는 프로젝트마다 달라서 근거가 없다.
- 결정: Plan 작성자는 요청의 낱말마다 뜻을 찾아 용어 목록에 적고, outcome을 검증자가 확인할 수 있는 말로 쓰고, 사용자가 말하지 않았는데 자기가 정한 것은 모두 가정으로 적는다. Goal 모드와 Plan 모드 지시문이 같은 문단(`goalAlignment`)을 쓴다. 내장 규칙 `workflow.goal.definition`은 버전 2가 됐다.
- 버린 안: Goal 모드도 Plan 승인 버튼을 누르게 하기. 사용자가 맞추려는 것은 무엇을 할지이고, 어떻게 할지는 맡기려는 것이다.

## 칸반 보드의 메모리는 프로세스 트리로 잰다 (2026-11-18)

- 계기: 사용자: 워커로 칸반 보드에 많은 작업이 돌 때 실제 메모리가 얼마나 드는지 보고 재야 한다.
- 구조: 카드 에이전트는 따로 프로세스가 아니라 백엔드 Node 프로세스 안에서 돈다. 카드가 띄운 명령(테스트, 빌드, worktree별 패키지 설치, git)과 MCP 서버가 그 아래 프로세스다. 메모리 지표는 없었다.
- 결정: 앱 밖에서 잰다. `profile collect-memory --pid <백엔드 pid>`가 백엔드와 그 아래 모든 프로세스의 resident memory를 몇 초마다 적고, `profile summarize`가 백엔드 본체와 아래 프로세스를 나눠 보여 준다. 앱 코드는 바꾸지 않는다.
  - 사용자가 정했다: 가짜 모델이 아니라 실제 모델로 실제 Goal을 돌려 잰다. 가짜 모델은 테스트와 빌드를 돌리지 않아 가장 큰 부분이 빠진다.
  - 같은 Goal을 동시 실행 수를 바꿔 가며 돌려 카드 하나당 증가분을 구한다.
- 남은 것: 실제 측정과 그 결과. 앱 안에 heap 지표를 둘지는 그 숫자를 보고 정한다.

## 호환 모델에 그 모델의 이전 추론을 돌려보낸다 (2026-11-18)

- 계기: 사용자가 GLM의 추론 필드 설명을 주고 우리 대응을 확인해 달라고 했다. 받는 쪽(스트림 `delta.reasoning`·`delta.reasoning_content`, `usage.completion_tokens_details.reasoning_tokens`)은 이미 맞았다. 보내는 쪽은 같은 모델이 쓴 assistant 턴의 추론을 요청에서 버리고 있었다.
- 실측(`GLM-5.3-Flash-NVFP4`, vLLM 직접): tool call 뒤 assistant 메시지에 추론을 붙이면 `reasoning_content`와 `reasoning` 모두 prompt_tokens가 170에서 199로 늘었다. chat template이 tool call 사이의 추론을 읽는다.
- 결정: 같은 모델이 쓴 assistant 턴의 추론을 `reasoning_content`로 보낸다. vLLM·DeepSeek·llama.cpp가 공통으로 읽는 이름이다. 다른 모델의 턴은 지금처럼 추론을 글로 바꿔 보낸다. 마지막 사용자 메시지 이전 턴의 추론을 버릴지는 template이 정한다.

## 호환 모델의 추론 단계는 모델마다 사용자가 고칠 수 있는 목록이다 (2026-11-18)

- 계기: GLM(vLLM)은 `/v1/models`에 추론 단계를 공개하지 않아 단계 선택기가 숨겨졌다. 그런데 실측하면 `reasoning_effort`가 동작을 바꿨다(`low`·`high`는 3번 모두 추론 토큰 0, `none`·`medium`·보내지 않음은 추론함). 2026-10-25의 "GLM-5.3 템플릿은 `reasoning_effort`를 반영하지 않았다"는 지금 서버와 맞지 않는다. 사용자: 서버가 이상한 것과 우리가 선택기를 안 보여 주는 것은 다른 문제다.
- 결정: 모델이 내놓는 단계는 사용자가 그 모델에 적은 목록, 서버가 공개한 비지 않은 목록, 표준 단계(`none`·`low`·`medium`·`high`) 순서로 정한다. 선택기는 항상 `default`(전송 안 함)를 먼저 둔다. 표준 단계는 "서버 지원 모름"으로 표시하고, `cheapestEffort`는 쓰지 않는다.
  - 우리가 정하는 것은 편집 화면의 초기값뿐이다. 서버가 공개한 목록과 `default`가 있으면 그것, 없으면 표준 단계로 채운다. 손대지 않고 저장하면 사용자 목록을 만들지 않는다.
  - 사용자 목록은 값과 시작 단계(`default`)를 갖고, 값은 `reasoning_effort`로 그대로 보낸다. 모델 목록을 다시 읽어도, 엔드포인트 주소를 바꿔도 남는다. "서버 값으로 되돌리기"가 지운다.
- 버린 안: 보이는 이름과 보내는 값을 따로 적기(예: "생각 끔" → `low`). 지금 GLM처럼 서버가 값을 이상하게 처리할 때만 필요하고, 그건 서버 템플릿을 고칠 문제다. 필요해지면 이 목록 위에 이름 칸을 더한다.
- 2026-10-25의 "공개된 강도 목록이 없으면 강도 선택기를 숨긴다"를 이 결정이 바꾼다.

## 구독 사용량 조회도 만료가 가까운 토큰을 갱신한다 (2026-11-18)

- 계기: 사용자가 Claude 조직계정의 사용량이 안 보인다고 했다. 그 계정은 선택되지 않아 모델 요청에 쓰이지 않았고, 사용량 조회는 토큰을 갱신하지 않으니 access token이 만료된 뒤로 계속 `credential_expired`였다. jcode는 계정마다 refresh token으로 갱신한 뒤 조회한다.
- 결정: 사용량 조회를 그 계정의 클라이언트(`SubscriptionOAuthClient.subscriptionUsage`)로 보낸다. 만료가 가까운 토큰은 먼저 갱신한다. 계정 클라이언트는 `SubscriptionAccountClients`가 앱에 하나만 두고, 프로바이더 레지스트리도 같은 것을 쓴다. 그래서 같은 계정의 모델 요청과 사용량 조회가 갱신 lock을 함께 쓰고, 회전하는 refresh token을 두 번 쓰지 않는다.
- `credential_expired`는 이제 로그인이 없거나 provider가 refresh token을 거절해 다시 로그인해야 한다는 뜻이다. 화면 문구도 "다시 로그인해 주십시오"로 바꿨다.
- 2026-10-12 M5의 "조회는 토큰을 갱신하지 않는다"를 이 결정이 바꾼다. 조회 빈도(계정마다 5분에 한 번, 429면 `Retry-After`까지 기다림)는 그대로다.

## 개선 항목 해석에도 모델을 따로 고른다 (2026-11-21)

- 계기: 프로젝트 개선 찾기가 항목을 해석할 때 채팅에서 선택한 모델(`ActiveProvider.selected`)을 그대로 썼고, 그 사실을 알리는 선택기는 어디에도 없었다. 사용자가 설정에서 찾지 못했고, `model_unavailable` 실패 문구도 "채팅에서 모델을 고르고"만 안내했다.
- 결정(사용자): 개선 해석도 역할 모델로 둔다.
  - `ModelRole`에 `improvement`를 더하고 `improvementModel` 설정 키에 저장한다. skill router와 달리 고르지 않으면 전역 선택을 따른다(해석은 사용자가 시작하는 일이라 기본값이 필요하고, router처럼 꺼둘 수 없다).
  - API는 GET·POST `/api/settings/improvement-model` `{model}`이고, skill router와 같은 검증(`ActiveProvider.chooseFor`)과 거부(`role_model_unavailable`)를 쓴다. 바꾸면 `improvementModel` 이벤트로 다른 창에 알린다.
  - 선택기는 개선 찾기 화면의 별도 "해석 모델" 섹션에 둔다. 스캔이 `model_unavailable`로 실패하면 문구가 그 섹션을 가리킨다.
- 버린 안: 칸반 설정의 Goal 역할 모델 옆에 두기. 개선 찾기는 칸반이 아니라 개선 화면에서 시작하므로 그곳에서 고르는 게 맞다.

## Effect를 4.1.5로 올리고 tsgo·Vite+를 함께 올린다 (2026-11-21)

- 결정(사용자): Effect catalog 6개를 4.1.2에서 4.1.5로 올린다. 같은 작업에서 `@effect/tsgo`를 0.73.2로, Vite+를 1.6.0으로 올리고 Effect 규칙을 Oxlint에서도 켠다.
- 4.1.5에는 우리 patch의 API(`FileSystem.openDirectory`·`statDescriptor`·`mtimeNs`/`ctimeNs`, ChildProcess `windowsVerbatimArguments`·`exitStatus`, `NodeHttpServer.createServer`)가 들어오지 않았다. 그래서 pnpm patch 3개를 4.1.5로 옮긴다. `effect`와 `platform-node-shared` patch는 그대로 적용되고, `platform-node`는 `Options` 타입이 바뀌어 `.d.ts` 한 곳의 위치만 다시 맞췄다.
- 4.1.3~4.1.5의 breaking 항목 중 이 저장소에 닿는 것은 없었다. `Tool.dynamic`은 `success: JsonValue`를 선언하고, `Toolkit.WithHandler.handle`·`encodedResult`는 직접 쓰지 않는다. `ConfigProvider.fromEnv()`가 처음 조회할 때 환경을 읽게 된 것과 OTLP 성공 span이 `Unset`이 된 것은 동작에 영향이 없다(`tools/profile`은 code 2만 오류로 본다).
- tsgo 0.73.2는 Oxlint 1.91~1.94와 tsgolint 7.0.2005~2007만 지원한다. Vite+ 1.3.0은 Oxlint 1.88을 쓰므로 Vite+를 함께 올린다. 1.7.0은 type-aware lint를 tsgolint 대신 tsrs로 돌려 바뀌는 범위가 커서, tsgolint를 쓰는 마지막 버전인 1.6.0(Oxlint 1.93, tsgolint 7.0.2006)을 고른다.
- tsgo 0.73.2에서 `preferSchemaOverJson`은 `globalJsonInEffect`(Effect 안)와 `globalJson`(Effect 밖)으로 나뉘었다. 같은 범위인 `globalJsonInEffect`만 error로 둔다. 실행 진입점의 `Effect.provide`는 더 이상 `strictEffectProvide`에 걸리지 않으므로 끄던 주석을 지운다.
- Effect 규칙 검사를 `tsc`에서 Oxlint로 옮긴다. 루트 `vite.config.ts`가 `apps/agent/**`·`packages/memory-agent/**`(지금까지 `tsc`가 검사하던 범위)에 `effecttsgo` plugin을 켜고, `@effect/tsgo`의 `strict` preset(기본 규칙 전부 error)에 두 tsconfig가 켜 두었던 기본 꺼짐 규칙을 더한다. tsconfig의 플러그인은 공식 안내대로 `diagnostics: false`로 두어 진단이 두 번 나오지 않게 한다. 그래서 pre-commit의 `vp check`도 Effect 규칙을 검사한다.
- 2026-09-24 결정대로 Effect 오류·경고는 모두 실패여야 한다. Oxlint의 `warn`은 실패하지 않으므로 tsconfig에서 warning이던 규칙도 error로 둔다. `unstableApiUsage` off(공식 RPC·Workflow·SQL 유지)는 그대로 둔다. 0.73.2의 새 규칙 14개도 error로 켜고, 걸린 11곳(`Effect.onError`·`zipWith`·`provideServiceEffect`·`as`·`fromResult`·`flatten`·`isFailure`)을 고쳤다.
- 결정(사용자): 범위도 lint로 넓혀 error로 켠 뒤 위반을 고친다. tsconfig와 lint 중에서는 공식 권장(lint)을 따른다. 그래서 Effect 규칙을 lint하는 모든 파일에 켠다. 지금까지 검사 밖이던 `tools/`·`lint/`·`packages/turbovec`에서 43건이 나왔고 이렇게 고쳤다.
  - 인자가 둘 이상인 export 함수(`missingPipeableSignature`)는 저장소의 `Function.dual` 형태로 바꿨다. `glossaryViolations`는 기본 인자를 없애고 호출하는 곳이 `glossary`를 넘긴다.
  - Schema 오류 클래스에 brand를 달고 `new` 대신 `.make`로 만든다. 서비스 키는 규칙이 정한 `context-generactive-agent/...` 형태로 바꿨다.
  - `tools/profile`의 수집기는 `Command.provide`로 layer를 받는다. 문구 검사의 Kiwi layer(문구가 있을 때만 만든다)와 worker 진입점은 기존 관례대로 이유 주석과 `strictEffectProvide:off`를 단다.
  - 문구 검사의 glob은 memory-agent처럼 `node:path`의 `matchesGlob` 대신 `minimatch`로 맞추고, hook 출력은 `Schema.fromJsonString`으로 인코딩한다.
- `tools/navigation-verification.mjs`(13건)는 README가 정한 저장소의 유일한 JavaScript 스크립트이고 Promise API로 브라우저를 다룬다. 걸린 규칙 6개만 override로 끄고, Effect로 옮길지는 따로 정한다. Oxlint는 override가 plugin을 함께 적지 않으면 그 plugin 규칙의 설정을 무시하므로, 끄는 override에도 `plugins: ["effecttsgo"]`를 적는다.

## 세션 요약도 그 대화가 쓰는 모델로 만든다 (2026-11-21)

- 계기: 대화 모델이 생긴 뒤에도 요약만 전역 기본 모델로 돌아, 로컬 모델 대화의 요약이 다른 공급자로 나가고, 요약 시작 비율을 다른 모델의 창으로 쟀다. `/compact` 한 호출 안에서 예산과 요약의 모델이 달랐다.
- 결정: 요약은 run과 `/compact`가 쓰는 모델(칸반 보드면 계획자 모델 → 대화의 모델 → 앱의 기본 선택)로 만든다. `TurnSummaries`는 전역 선택을 읽지 않고 부르는 쪽이 넘긴다.
- 대체하는 결정: "모델은 대화마다 둔다 (2026-11-14)"의 "그대로인 것" 중 "요약".
- 확인: `tests/compaction/agent-chat.test.ts`의 "summarizes with the model it is given, not the app's selection".

## 컨텍스트 표시는 오래된 메시지를 빼기 시작하는 지점으로 경고한다 (2026-11-21)

- 계기: 경고가 모델 창의 60%에서 켜졌는데, 실제 생략은 `min(창의 55%, 128,000 토큰)`에서 일어나 큰 창 모델에서는 경고 없이 앞 대화가 빠졌다. 창이 1M인 모델은 12.8%에서 이미 메시지를 뺀다. `compactAtTokens`·`Budget.compactAt`는 늘 0인 옛 필드였다.
- 결정: `ContextView.leaveOutAtTokens`(`budgetFor(windowTokens).leaveOutAt`)를 싣고, 표시는 그 80%부터 경고하며 카드에 "오래된 메시지 생략 시작" 줄로 그 값을 보인다. 막대와 %는 모델 창 대비로 둔다. `compactAt` 필드를 지운다.
- 128,000 상한(`leaveOutAtMost`)의 이유는 `compaction.ts`의 doc comment대로다. 한 run이 앞 요청에 이어 붙이므로 큰 창에서 매 step 수십만 토큰을 다시 보내지 않게 하는 상한이다. 이 상한을 결정 기록에 처음 적는다.
- 한계: `leaveOutAtTokens`는 메시지 추정치 기준이고 `usedTokens`는 공급자가 센 전체(지침·도구 포함)라 경고가 조금 일찍 켜진다.
- 확인: `apps/agent/app/entry/chat/context-meter.browser.tsx`(창 1,000,000, 생략 시작 128,000, 사용 110,000이면 경고 색), `packages/memory-agent/tests/compaction/agent-chat.test.ts`.

## 검증자는 카드 에이전트와 같은 도구를 받고, 검사는 프로젝트 명령으로 돌린다 (2026-11-21)

- 계기: 카드 지침은 검사(테스트, 빌드, lint)에 코드 스킬이 없으면 `save_code_skill`로 저장하라고 했다. 그런데 권한 모드가 `ask`가 아니면 모든 단계가 프로젝트 명령 목록의 명령인 sh 스킬을 `project_command`로 거부한다(`skills/code-skills.ts`). 검증자는 `run_command`도 스킬 저장도 없어서, 테스트가 목록에 있는 `vp test`뿐이면 그 검사를 돌릴 길이 없어 "실행 안 됨"으로 남을 수 있었다. 카드와 검증자의 스킬 지침은 `find_skill`을 말했지만 도구 목록에서 걸러졌다.
- 결정(사용자: "검증자가 실행자보다 작은 권한을 가질 이유는 없다"):
  - 카드 에이전트와 검증자는 같은 도구 이름 집합(`cardToolNames`, `find_skill` 포함)을 받는다. 검증자는 여기에 `record_card_verdict`만 더 받는다. `verifierToolNames`는 없앴다.
  - 검사는 프로젝트 명령 목록의 줄을 `run_command`(access "write")로 돌린다. 목록에 없는 검사 명령은 `save_project_commands`로 목록에 넣는다. 코드 스킬은 목록 한 줄로 담을 수 없는 여러 단계 프로그램에만 쓴다. 그래서 `project_command` 거부와 부딪히지 않는다(그 규칙은 바꾸지 않았다).
  - 검증자가 판정 대상 작업을 고치면 그 판정은 통과가 아니다. 카드 작업은 검증 전에 카드 브랜치에 commit되므로(`card-queue.ts`의 `commitWork`) 검증자가 고친 내용은 통합되지 않고, 고친 채로 통과하면 통과한 것과 합쳐지는 것이 달라진다. owner가 검증 전후의 추적 파일 변경(`git diff HEAD`의 파일별 해시)을 비교해 달라졌으면 판정과 관계없이 `VerdictFailure.ChangedWork`(고친 파일 이름을 담는다)로 처리한다. 추적하지 않는 새 파일은 비교하지 않는다(테스트가 만드는 산출물 때문이다). 고친 내용은 되돌리지 않는다(프로젝트 폴더 자체에서 도는 경우 사용자 변경과 섞여 있을 수 있다). git을 읽지 못하면 기록한 판정을 쓰고 로그만 남긴다.
- 대체하는 결정: "카드 에이전트와 검증자도 스킬 카탈로그와 read_skill을 받는다 (2026-11-13)"의 "검증자는 쓰기 도구가 없다", "스킬은 목록으로 보이지 않고 find_skill로 찾는다 (2026-11-13)"의 "카드 에이전트와 검증자는 스킬 도구가 없고 `run_skill`만 쓴다", "호스트 명령은 접근 수준을 정해 `run_command`로 실행한다 (2026-11-14)"의 "검증자는 받지 않는다".
- 열어 둔 것: 검증자의 `run_command` 쓰기 호출도 카드 에이전트처럼 권한 모드에 따라 승인을 묻는다. `ask` 모드에서는 검증마다 승인 창이 늘 수 있다. 검사 산출물이 추적 파일을 바꾸는 프로젝트(스냅샷을 다시 쓰는 테스트)는 `ChangedWork`로 실패할 수 있으므로, 그런 사례가 보이면 비교에서 뺄 규칙을 따로 정한다.
- 확인: `tests/kanban-skills.test.ts`(검증자 도구가 카드 에이전트의 도구를 모두 포함하고 `find_skill`·`run_command`·`record_card_verdict`가 있음, 실제 검증자 경로에서 추적 파일을 고친 판정은 `ChangedWork`로 통과하지 않고 고치지 않으면 기록한 대로 통과). `src/kanban/kanban-flow.test.ts`는 검증자를 스크립트 서비스로 바꿔 `runVerifier`를 거치지 않으므로 만들지 않았다.

## 처음 Plan의 승인자는 프로젝트 권한 모드가 정한다 (2026-11-22)

- 결정: Plan을 누가 승인하는지는 프로젝트 권한 모드 하나가 정한다. 입력창의 Goal/Plan 모드를 없앤다.
  입력창에는 Chat과 Goal만 있다.
- 정렬 질문은 모든 권한 모드에서 먼저 한다. Goal을 처음 저장하는 run은 Plan을 만들지 않고, 이해한
  내용·가정·뺀 것·질문을 사용자에게 말한다. 사용자가 답한 뒤의 run이 Plan을 만든다.
- 그 Plan은 `ask`에서 사용자가 "승인하고 실행"을 눌러야 시작한다. `auto`와 `full`에서는 사용자가 정렬
  질문에 답한 run이 끝날 때 서버가 시작한다. `auto`의 검토 모델은 처음 Plan을 심사하지 않는다.
- 계기: 승인자를 정하는 손잡이가 둘이었다. 도구 호출과 실행 중에 더해진 카드는 권한 모드가, 처음 Plan은
  입력창의 모드가 정했다. `ask` 프로젝트의 Goal 모드는 파일 쓰기 한 번은 묻고 카드 스무 장짜리 Plan은
  묻지 않고 시작했다. Plan 모드는 무엇을 원하는지 맞추지 않은 채 Plan을 만들었다.
- 앞선 결정과의 관계: 2026-11-18 "Goal은 맞춘 뒤에 맡긴다"의 정렬 질문을 Plan 모드였던 경로까지
  넓혔다. 그 결정이 버린 안 "Goal 모드도 Plan 승인 버튼을 누르게 하기"는 `ask`에 한해 받아들인다.
  2026-11-09의 "새 Plan 승인은 프로젝트 권한 모드를 따른다"를 처음 Plan까지 넓힌 것이다.
- 남긴 것: 저장된 값 `mode`와 `/execute`. `mode`는 읽지 않는다. 뒤따르는 작업이 지운다. `/plan`은
  없앴다.
- 사용자: "프로젝트 권한모드 하나로 해야하는게 맞을듯.", "M1이 원래 의도였다."

## 대화에 들어오는 메시지는 세션 inbox 하나에 둔다 (2026-11-22)

- 결정(사용자): 대화에 들어오는 메시지는 한 종류다. 꼬리표 둘로 가른다. 누가 보냈는가(사용자, 끝난 작업,
  다른 대화, 보드)와 언제 전달하는가(지금 끼어든다, 쉬고 있으면 깨운다, 다음 run을 기다린다). 세션 inbox 표
  하나가 지금의 장부들을 대신한다.
- 계기: 대화에 "사용자가 지금 치지 않은 메시지"가 들어오는 길이 다섯이었고, 보내는 쪽마다 표, claim 규칙,
  재시작 복구, 알림 멈춤 검사를 따로 가졌다. 새 보내는 쪽이 생길 때마다 이것들을 다시 만들었다.

  | 누가 보냈나          | 두던 곳                                          | 실행 중인 run에 끼어드나      | 쉬는 대화를 깨우나      |
  | -------------------- | ------------------------------------------------ | ----------------------------- | ----------------------- |
  | 사용자(대기 메시지)  | `queued_messages`                                | 도구 경계에서, 또는 답을 끊고 | 서버가 다음 턴으로 보냄 |
  | 끝난 하위 작업       | `parent_notifications`                           | 다음 모델 호출 앞             | `delivery='wake'`일 때  |
  | 끝난 백그라운드 작업 | `background_tasks.delivered_*`                   | 다음 모델 호출 앞             | `delivery='wake'`일 때  |
  | 다른 대화            | `session_dispatches` + `session_dispatch_claims` | 다음 모델 호출 앞             | 안 깨움                 |
  | 칸반 보드            | 메모리 `kanbanAttention`                         | 안 끼어듦                     | 깨움                    |

- 첫 단계: `session_inbox` 표와 `SessionInbox` 서비스(`packages/memory-agent/src/sessions/inbox.ts`)를
  만들었다. 행은 `sender`(user·task·conversation·board)와 `delivery`(interrupt·wake·next_run)를 가진다.
  다른 대화가 남긴 메시지가 먼저 옮겨 왔다(`sender`는 conversation, `delivery`는 next_run). 동작은 같다:
  다음 run에 전달하고, 쉬는 대화를 깨우지 않는다. `SessionDispatches`는 받는 대화 검사와 `notify_session`
  도구를 맡고 저장과 읽기는 inbox를 부른다. 옛 행은 migration 한 단계가 옮기고 옛 표 둘을 지운다.
- 대체하는 결정: "세션 dispatch는 표에 영속으로 저장한다 (2026-11-13)"의 표 이름(`session_dispatches`)과
  "대상 세션의 다음 run에 전달한다 (2026-11-13)"의 claim 표(`session_dispatch_claims`). claim은 이제 inbox
  행의 두 열(`claimed_run_id`, `claimed_at`)이다. claim한 run이 행을 들고 있는 동안 `state`는 `waiting`이다.
- 달라진 것 둘:
  - 옛 표는 보낸 대화가 지워지면 그 대화가 보낸 행도 지웠다(`ON DELETE CASCADE`). 이제 보낸 대화는 payload
    안의 값이라, 보낸 대화가 지워져도 이미 남긴 메시지는 전달된다.
  - 옛 표의 `CHECK (from_session_id <> to_session_id)`가 없어졌다. 자기에게 보내는 것은 `notify`의 검사만
    막는다.
- 남은 단계: 끝난 작업, 보드, 사용자의 대기 메시지를 inbox로 옮기고, 화면에 inbox를 보인다. `delivery`의
  `wake`와 `interrupt`는 아직 아무도 쓰지 않는다. `wake`는 끝난 작업과 보드를 옮길 때, `interrupt`는 사용자의
  대기 메시지를 옮길 때 쓴다.
- 확인: `packages/memory-agent/tests/sessions/inbox.test.ts`(claim, 돌려주기, 전달, 알림 멈춤, 재시작 정리),
  `tests/session-inbox-migration.test.ts`(옛 행과 claim이 옮겨짐), 그대로 통과하는
  `tests/sessions/dispatches.test.ts`·`tests/agent/dispatch-delivery.test.ts`·
  `tests/agent/notify-session-record.test.ts`.

## 워크플로 상태는 Goal/Plan 모드를 저장하지 않는다 (2026-11-22)

"처음 Plan의 승인자는 프로젝트 권한 모드가 정한다 (2026-11-22)"로 입력창의 Plan 모드가 없어진 뒤에도
워크플로 상태에는 `mode: plan | goal`이 남아 있었다. 그 값을 읽어 동작을 가르는 코드는 없었다.

- 상태에서 `mode`를 지웠다. 타입 `WorkflowMode`, 이동 `plan`, 표 `workflow_state_revisions`의 열 `mode`도
  지웠다.
- 화면이 청하는 이동은 `chat`, `goal`, `run` 셋이다. `goal`은 shaping으로 옮긴다.
- 예전 버전이 저장한 phase(`goal`, `plan`, `execute`, `verify`)는 계속 읽는다. `goal`과 `plan`은 shaping,
  `execute`와 `verify`는 running이다.
- ledger의 `phase_changed` 사건은 이제 `shaping -> running`처럼 phase만 적는다. 예전 사건의
  `shaping (plan)` 같은 글자는 그대로 남는다.

구현: 계획 032.

## 대화는 어느 탭에서든 조작한다 (2026-11-22)

- 결정(사용자): 세션 소유권(lease)을 끝까지 없앤다. 어느 탭이든 대화를 조작하고, 동시에 온 조작은 서버가
  순서대로 처리한다.
- 계기: 2026-11-02의 세 단계(모든 탭이 run을 따라 읽기, 서버가 대기 메시지 보내기, 세션별 초안) 뒤에도
  서버가 다른 탭의 조작을 `session_in_use`로 거절했고, 두 번째 탭은 입력창 대신 막대를 보였다.
- 동시에 온 조작: run은 한 번에 하나(`run_in_progress`)이고 늦은 메시지는 대기열로 간다.
- 결정(사용자, 2026-11-22): 이미 답한 승인은 다른 탭에서도 닫힌다. 사용자의 말: "이미 승인된 요청은 요청이
  안가는게맞고, 사용자 ui에도 동기화되는게맞아". 탭은 다른 탭의 답으로 시작한 run을 들으면 대화를 다시 읽어
  카드를 닫는다. 그 소식을 듣기 전에 누른 늦은 답은 서버가 run을 시작하지 않고 거절하고
  (`approval_not_pending`, 그 run이 도는 중이면 `run_in_progress`), 화면은 안내 없이 대화를 다시 읽는다.
  - 고려하고 택하지 않은 것: 지금처럼 요청을 받아들여 stream 안에서 실패시키기(늦은 탭에 실행 실패 안내가
    뜬다).
  - 고려하고 택하지 않은 것: 늦은 탭에 "승인 목록이 바뀌었습니다" 안내를 띄우기(사용자가 잘못한 일이 없는데
    오류로 보인다).
- lease는 보안 경계가 아니었다. 다른 origin을 막는 403 검사는 그대로다.
- 대체하는 결정: "R03: 다른 창이 쓰는 세션은 읽기 전용으로 연다", 2026-10-18의 lease claim 재시도와 "이 대화를
  쓸 수 있는지 확인하지 못했습니다" 막대, "대화 보관 (2026-09-15)"의 "다른 탭이 쓰고 있는 대화(423)는 보관과
  복원하지 않는다".
- 남은 일: `holder` 인자, lease API, `SessionLeases`는 계획 029가 지운다. ACP 브리지는 그때까지 에디터 연결
  하나만 받는다.
- 계획 029: `holder` 인자, `X-Session-Holder` 헤더, lease API, `SessionLeases`, run 상태의 `lease` 필드를 지웠다.
  ACP 브리지도 lease를 잡지 않아 같은 대화에 에디터 연결을 여럿 받는다.
- 확인: `packages/memory-agent/tests/chat/two-pages.test.ts`(두 탭이 한 대화를 조작, 늦은 답은 run 없이
  거절), `tests/chat/session.test.ts`의 "an approval another page answered closes here, and a late answer to
  it is dropped".

구현: 계획 028.

## 도구 승인의 답은 승인과 거절 둘이다 (2026-11-23)

- 결정(사용자): 도구 승인의 답은 어디서 물었든 승인과 거절 둘이다. 서버의 `editedArgs`(인자를 고쳐서
  승인)를 지웠다. 인자를 바꾸고 싶으면 거절하고 모델에게 말로 고쳐 달라고 한다.
- 계기: 메인 대화의 승인만 `editedArgs`를 받았고 서브에이전트·카드·외부 에이전트의 승인은 받지 않았다.
  화면은 어디서도 그것을 보내지 않았다. 같은 질문이 경로마다 다른 선택지를 가졌다
  (`plans/consistency-rules.md` R3).
- 버린 안: 화면에 인자 편집을 만들고 모든 경로의 승인에 `editedArgs`를 받게 하기. 도구마다 편집 화면이
  필요하고, 고친 인자로 실행하는 길은 승인한 것과 실행하는 것이 같은지 검사하는 자리를 늘린다.
- 남은 것: 승인한 인자와 실행할 인자가 다르면 돌리지 않는 검사(`run.ts`의 `approvedArgs`)는 그대로다. 묻는
  경로 셋을 계약 하나로 합치는 일은 뒤에 한다.
- 호환: 이미 저장된 승인 요청은 옛 `responseSchema`를 갖고 있어 `editedArgs`를 담은 답이 검사를 지나지만,
  서버는 그 값을 읽지 않고 보여 준 인자로 돌린다.

구현: 계획 034.

## 앱이 모델에게 전할 알림은 orchestrator notifications에 둔다 (2026-11-23)

- 결정(사용자, 2026-11-23): 표 `session_inbox`의 이름을 `orchestrator_notifications`로 바꾼다.
- 까닭: `session_inbox`는 사용자의 알림함처럼 읽혔다. 이 표는 사용자가 보는 알림이 아니다. 앱이 사용자 대신
  모델에게 전할 것(끝난 작업, 다른 대화가 남긴 메시지, 보드의 호출)을 두는 서버의 표다. 코드는 그렇게 넣은
  메시지를 이미 orchestrator가 보낸 메시지라고 부른다(`chat-store/schema.ts`의 `OrchestratorNote`).
- 모델은 이 표를 도구로 열지 않는다. 서버가 모델을 부르기 전에 꺼내 모델 입력에 넣는다. 까닭: 모델이 도구를
  부르지 않으면 알림이 전해지지 않고, 쉬는 대화를 깨우는 일은 서버만 할 수 있다. 모델이 먼저 읽는 길(끝난
  백그라운드 작업의 결과를 기다리는 도구)은 그대로 있다.
- 사용자가 답 도중에 보낸 메시지는 `queued_messages`에 남는다. 쓴 쪽이 사람이라 규칙이 다르다: 고치고 지울 수
  있고, 멈춘 뒤에는 본인이 확인해야 나가고, 순서 번호와 첨부가 있고, 사용자 turn으로 들어간다. 그래서 이 표의
  보낸 쪽(`sender`)에서 `user`를 뺐다. 남은 값은 `task`, `conversation`, `board`다.
- "언제 전하나"의 값(`interrupt`, `wake`, `next_run`)은 타입 하나(`MessageDelivery`,
  `packages/memory-agent/src/sessions/message-delivery.ts`)로 알림과 사용자 메시지가 같이 쓴다. 사용자 메시지의
  `steer`는 `interrupt`, `queue`는 `wake`와 같은 뜻이다. 사용자 메시지 큐가 이 타입을 쓰게 하는 것은 뒤의
  일이다.
- 바뀐 이름:

  | 지금까지                                               | 바꾼 뒤                                                                        |
  | ------------------------------------------------------ | ------------------------------------------------------------------------------ |
  | 표 `session_inbox`                                     | `orchestrator_notifications`                                                   |
  | 인덱스 `session_inbox_waiting`                         | `orchestrator_notifications_waiting`                                           |
  | 인덱스 `session_inbox_claimed`                         | `orchestrator_notifications_claimed`                                           |
  | 파일 `src/sessions/inbox.ts`                           | `src/sessions/orchestrator-notifications.ts`                                   |
  | 서비스 `SessionInbox`                                  | `OrchestratorNotifications`                                                    |
  | 서비스 키 `"memory-agent/sessions/inbox/SessionInbox"` | `"memory-agent/sessions/orchestrator-notifications/OrchestratorNotifications"` |
  | `InboxSender`                                          | `NotificationSender`                                                           |
  | `InboxDelivery`                                        | `MessageDelivery` (`src/sessions/message-delivery.ts`)                         |
  | `InboxState`                                           | `NotificationState`                                                            |
  | `inboxPayloads`                                        | `notificationPayloads`                                                         |
  | `NewInboxEntry`, `InboxEntry`                          | `NewNotificationEntry`, `NotificationEntry`                                    |
  | `InboxStoreFailed`                                     | `NotificationStoreFailed`                                                      |

  메서드 이름(`put`, `pending`, `claim`, `release`, `deliverClaimed`, `deliver`)과 열 이름은 그대로다.

- 옛 행은 migration 한 단계(`orchestratorNotificationsMigration`)가 새 표로 옮기고 옛 표를 지운다. 행과 claim
  열은 그대로 옮긴다. `sender`의 CHECK가 바뀌므로 표의 이름만 바꾸지 않고 다시 만든다.
- 동작은 바뀌지 않는다.
- 대체하는 결정: "대화에 들어오는 메시지는 세션 inbox 하나에 둔다 (2026-11-22)"의 표·서비스 이름과, 보낸 쪽에
  사용자가 있다고 한 부분. 그 밖은 그대로다.
- 고려하고 택하지 않은 것:
  - 이름 `model_inbox`, `session_notices`, `pending_inputs`, `pending_orchestrator_jobs`.
  - 모델이 여는 도구로 알림을 읽게 하기.
  - 사용자 메시지까지 한 표에 두기.
- 확인: `packages/memory-agent/tests/sessions/orchestrator-notifications.test.ts`(claim, 돌려주기, 전달, 알림
  멈춤, 재시작 정리), `tests/orchestrator-notifications-migration.test.ts`(행과 claim이 그대로 옮겨짐, `user`는
  보낸 쪽이 아님), `tests/session-inbox-migration.test.ts`.

구현: 계획 035.

## 검색의 coverage count는 읽기와 따로 세고, 늦으면 없이 답한다 (2026-11-23)

- 계기: 2026-11-23 api-iamport 세션의 find_memory가 두 번 `request-timeout`으로 실패했다. 두 번째는 읽기
  자체가 1.0초였는데, 같은 명령 안에서 읽기 뒤에 세던 coverage count가 2.9초 걸려 owner의 reply 기한(읽기
  예산 2초 + 2초)을 넘겼다. 같은 count는 혼자 0.2–0.3초다. 카드 run, 로컬 모델, 바쁜 디스크가 머신을 같이
  쓰고 있었다. count는 모델에게 주는 힌트인데 검색 전체를 실패시켰다.
- 결정: count를 owner 명령 `memory-coverage`로 읽기(`memory-search`)에서 떼어 낸다.
  - 검색은 읽기가 끝난 뒤 count를 맡기고, 순위를 매기고 그래프를 걷는 동안 최대 2초(`coverageWait`) 기다린다.
    읽기와 reranker가 받는 시간과 같다. 그 안에 오지 않거나 실패하면 `FindResult.coverage` 없이 답한다.
  - count는 호출자가 떠나도 worker에서 끝까지 돈다(동기 SQLite라 멈출 수 없다). 그동안 다음 명령은 줄에서
    기다리고, 줄에서 기다린 시간은 그 명령의 reply 기한에 들지 않는다.
  - `memory-coverage`의 reply 기한은 15초다. 기한은 응답하지 않는 worker를 가리는 것이고, 기한을 넘긴 작업은
    그때 기다리던 모든 호출을 `request-timeout`으로 끝내기 때문이다.
  - 미해석 수는 허용 프로젝트 전부에서 센다. 전에는 다른 프로젝트 읽기가 실패하면 그 프로젝트를 빼고 셌다.
- 모델이 읽는 모양: `unindexed`, `textUnindexed`, `uninterpreted`는 결과의 맨 위가 아니라 `coverage` 안에
  있고, 세지 못했으면 `coverage`가 없다. 전에는 세지 않은 수를 0으로 채워 다 덮은 것처럼 보였다(CLI는 count가
  실패하면 0을 돌려줬다).

## 검색은 질문의 임베딩을 2초까지만 기다린다 (2026-11-23)

- 계기: 같은 세션에서 한 줄 질문의 임베딩이 13.6초, 10.6초 걸렸다(평소 0.05–0.5초). 읽기 예산 2초는 임베딩이
  끝난 뒤에야 시작해서, 검색 한 번이 18초를 넘었다.
- 결정: `MemorySearch`는 질문의 임베딩을 최대 2초(`queryEmbedWait`) 기다린다. 읽기와 reranker, coverage
  count가 받는 시간과 같다. 넘으면 벡터 채널 없이 text·morph로 읽고 `degraded: ["vector"]`로 알린다. 임베딩
  모델이 없을 때와 같은 길이다.
  - ONNX 추론은 멈출 수 없어서, 임베딩은 서비스의 scope에서 따로 돌고 검색은 그것을 기다리지 않는다. 끝나지 않은
    batch는 worker에서 끝까지 돈다. 그동안 다음 질문의 임베딩은 줄에서 기다린다.
  - find_memory, 턴의 기억 보충, 해석 후보 검색이 모두 이 길을 지난다.
- 버린 안: 임베딩에 쓴 시간을 읽기 예산에서 빼기. 머신이 바쁠수록 읽기가 `budget-exceeded`로 끝나 아무것도
  못 찾는다. 벡터 채널만 빠지는 편이 낫다.

## 알림은 규칙 하나로 전하고, 끝난 백그라운드 작업이 그것을 따른다 (2026-11-23)

- 결정(사용자, 2026-11-23): 앱이 모델에게 전할 알림은 종류와 관계없이 규칙 하나를 따른다.
  1. run이 알림을 잡는다(claim). 그 run이 정상으로 끝나거나 승인을 기다리며 멈추면(`completed`,
     `interrupted`) 전한 것으로 적는다. 실패하거나 취소되면 claim을 지워 다음 run이 다시 받게 한다.
  2. 앱을 다시 시작할 때도 같은 기준으로 정리한다. 도중에 죽은 run이 잡았던 알림은 다음 run이 다시 받는다.
  3. 사용자가 멈춘 대화는 사용자의 다음 메시지가 올 때까지 알림을 잡지 않는다.
- 까닭: 지금까지는 종류마다 달랐다. 끝난 백그라운드 작업은 run 도중에 앱이 죽으면 알림을 잃었다. 끝난 하위
  작업은 승인을 기다리던 run을 재시작 때 못 들은 것으로 봐서 알림이 두 번 갔다. 다른 대화가 남긴 메시지는
  이미 이 규칙대로 돈다(`OrchestratorNotifications`의 `claim`, `release`, `deliverClaimed`, 시작할 때의 claim
  정리).
- 이 규칙을 따르는 것: 다른 대화가 남긴 메시지(계획 030), 끝난 백그라운드 작업(이 항목). 아직 따르지 않는
  것: 끝난 하위 작업(`parent_notifications`), 보드의 호출. 뒤에 옮긴다.
- 끝난 백그라운드 작업의 알림이 `orchestrator_notifications` 표로 왔다. 작업 하나에 행 하나다. 행의 id는 작업
  id, `sender`는 task, `delivery`는 작업을 시작할 때 정한 값(wake나 next_run)이다. payload는 끝난 작업의
  모양이다(`packages/memory-agent/src/tools/background-end.ts`의 `BackgroundTaskEnd`).
- `background_tasks`의 `delivered_to_run_id`·`delivered_at` 열과 인덱스 `background_tasks_untold`를 지웠다.
  옛 행은 migration 한 단계(`backgroundEndsNotificationsMigration`)가 옮긴다. 이미 알린 끝도 delivered 행으로
  옮긴다. 어느 run이 그 끝을 들었는지가 지워지는 열에만 있었기 때문이다. `background_tasks.delivery` 열은
  남는다.
- 알림 저장소가 바뀐 것:
  - `claim(sessionId, runId, sender)`이 보낸 쪽을 받아 그 보낸 쪽의 행만 잡는다. run의 hook이 보낸 쪽마다
    따로 있어서다.
  - `wakes(sessionId)`가 쉬는 대화를 깨울 행(기다리고, claim되지 않았고, `delivery`가 wake)이 있는지 답한다.
    보낸 쪽을 가리지 않는다. 사용자가 알림을 멈춘 대화에는 없다고 답한다.
  - `putOnce(entry)`는 보낸 쪽이 정한 id로 행을 넣고, 그 id의 행이 이미 있으면 그대로 둔다.
- 끝을 적는 `UPDATE`와 알림 넣기는 한 transaction이 아니다. 끝을 적은 뒤에 `putOnce`로 넣는다. 그 사이에
  프로세스가 죽으면 다음 시작 때, 끝났는데 알림 행이 없는 작업마다 행을 채운다. 묶지 않은 까닭: 묶으면 끝을
  저장하지 못했을 때 rollback이 그 시도가 남긴 것까지 지워, 끝을 한 번만 적으려 했는지를 보는 테스트
  (`tests/agents/background-tasks.test.ts`의 "an end that cannot be saved …")가 셀 것이 없어진다.
- `BackgroundTasks`의 `consume`, `release`, `wakes`를 지웠다. run의 hook(`agent/task-notifications.ts`)이 알림
  저장소에서 잡고, run이 끝났으면 delivered로 바꾸고(`deliverClaimed`), 끝나지 못했으면 돌려준다.
  `waitResult`로 결과를 읽은 run은 그 끝을 이미 안 것이므로 그 행을 바로 delivered로 바꾼다.
- 달라진 동작 다섯:
  1. 멈춘 대화의 run은 끝난 백그라운드 작업도 듣지 않는다. 지금까지는 다른 대화의 메시지만 그랬다. 사용자가
     멈춘 대화에서 사용자의 메시지 없이 도는 run(예: 승인에 답해 이어지는 run)이 끝난 작업을 들었다. 이제는
     사용자의 다음 메시지가 멈춤을 풀 때까지 기다린다. 규칙의 3번이다.
  2. 끝을 듣던 run이 끝나기 전에 앱이 죽으면, 그 끝을 다음 run이 다시 듣는다. 지금까지는 run이 잡는 순간
     `delivered_at`을 적고 재시작 때 되돌리지 않아, 듣지 못한 채 알린 것으로 남았다.
  3. 끝난 run이 들은 끝은 run이 끝날 때 delivered가 된다. 지금까지는 잡는 순간 적었다. run이 도는 동안 그
     행은 `waiting`이고 `claimed_run_id`가 그 run이다.
  4. 자동으로 시작하려던 run이 끝을 잡은 뒤 시작을 거절당하면, 그 끝은 재시작 뒤에 다시 알려진다.
     지금까지는 알린 것으로 남아 전해지지 않았다. 이제는 claim이 재시작까지 남고(그동안 `wakes`는 false다)
     재시작 때 풀린다. 끝난 하위 작업의 알림이 지금 그렇게 돈다. 거절하는 자리에서 claim을 바로 돌려주는
     것은 따로 할 일이다.
  5. 끝을 저장하지 못한 작업을 기다려 읽은 run이 있어도, 재시작 뒤 그 작업의 끝(`interrupted`)을 한 번
     알린다. 지금까지는 `waitResult`가 실행 중으로 남은 행에도 `delivered_at`을 적어 다시 알리지 않았다.
- 덧붙임: 끝난 하위 작업의 알림을 옮길 때까지, 멈춘 대화의 run 하나가 끝난 하위 작업은 듣고 끝난 백그라운드
  작업은 듣지 않는다.
- 모델이 읽는 글(`agent/orchestrator-message.ts`)은 바뀌지 않는다.
- 대체하는 결정: "백그라운드 작업은 Work Trace에 남기지 않는다 (2026-11-12)"의 "이 행이 끝 알림도 맡는다.
  `delivered_to_run_id`·`delivered_at`이 비어 있으면 아직 알리지 않은 끝이다" 부분. 그 밖은 그대로다.
- 확인: `packages/memory-agent/tests/sessions/orchestrator-notifications.test.ts`(보낸 쪽을 가려 잡기, 깨울
  행, id가 같으면 한 번만 넣기), `tests/agents/background-tasks.test.ts`(끝을 잡고 돌려주기, 끝난 run의 전달,
  기다려 읽은 끝, 재시작 뒤의 끝), `tests/background-ends-notifications-migration.test.ts`(옛 행이 옮겨짐),
  `tests/background-tasks-migration.test.ts`.

구현: 계획 033.

## 사용자가 붙인 대화 링크는 그 대화 하나만 연다 (2026-11-24)

- 계기: 2026-11-23 api-iamport 세션에 사용자가 pay-iamport 대화의 앱 링크(`?project=…&session=…`)를 붙였다.
  모델은 링크를 Figma URL로 읽어 Figma 도구에 프로젝트 id와 세션 id를 넣었다. 기억 도구에는 세션이나 프로젝트를
  id로 읽는 길이 없었다.
- 결정(사용자, 2026-11-24): 사용자가 메시지에 붙인 대화 링크만 그 대화 하나를 연다(`memory/linked-sessions.ts`의
  `LinkedSessions`).
  - 대화의 사용자 메시지에서 링크를 찾아, 세션이 링크의 프로젝트에 있는지 확인한다. 대화 하나가 따르는 링크는
    처음 4개다.
  - run의 system 프롬프트 끝에 링크된 대화를 알린다. 링크가 앱의 대화라는 것, 그 대화의 최근 user·assistant
    메시지 24개(node id와 앞 200자), 전체 수다. 없는 대화와 닫힌 대화도 그렇다고 적는다.
  - 그 run의 read_evidence와 trace_evidence는 링크된 대화의 node도 읽는다. 다른 프로젝트 기억 설정
    (`crossProjectRecall`)이 꺼져 있어도 그렇다. 사용자가 링크를 붙인 것이 그 대화 하나에 대한 동의다. 모델이
    id를 지어내도 열린 대화가 아니면 읽지 못한다.
  - find_memory는 링크된 대화를 검색하지 않는다.
  - 다른 프로젝트 기억에서 빠진 프로젝트(`cross_recall_excluded`)의 대화는 링크가 있어도 닫혀 있다. 모델에게는
    사용자에게 알리라고 적는다.
  - 외부 agent run, 하위 에이전트와 카드 run에는 적용하지 않는다.
- 버린 안:
  - `list_outside_files`처럼 프로젝트 밖 기억을 읽는 도구. 기억의 경계는 이미 `crossProjectRecall`이 정한다.
    설정이 꺼져 있을 때 그 도구만 열리면 설정을 우회한다.
  - find_memory가 프로젝트 id를 받기. 모델이 아무 id로 다른 프로젝트를 검색할 수 있게 된다. 링크를 받은
    경우에는 프로젝트 전체가 아니라 그 대화 하나면 된다.

## 시작하지 못한 자동 run은 잡은 알림을 돌려준다 (2026-11-24)

- 계기: 사용자의 메시지 없이 서버가 시작하는 run(자동 run)은 시작을 준비하며 알림을 잡는다. 그 뒤 시작이
  거절되거나 실패하면(모델을 준비하지 못함, 다른 run이 먼저 대화를 차지함, Goal의 장부를 열지 못함) run은 한
  번도 돌지 않는다. 잡은 것을 돌려주는 코드는 run의 hook에만 있어서, 그 알림은 없는 run에 잡힌 채 앱을 다시
  시작할 때까지 남았다. 그동안 다음 run도 그 소식을 듣지 못했고, `wakes`가 false를 답해 자동 run도 다시
  시도되지 않았다.
- 결정: 알림 규칙의 1번("실패하거나 취소되면 claim을 지워 다음 run이 다시 받게 한다")을 시작하지 못한 run에도
  적용한다. `AgentChat.start`가 일찍 끝나면 그 run id로 잡은 알림(끝난 하위 작업, 끝난 백그라운드 작업)을
  돌려준다. 거절로 끝나든 오류로 끝나든 중단되든 같다. run이 자기 log를 따라가기 시작한 뒤에는 지금처럼 run의
  hook이 정리한다.
- 돌려준 뒤: 그 알림은 다음 run이 듣는다. 돌려주는 것만으로 자동 run을 다시 시작하지는 않는다. 다음에 그
  대화를 깨우는 일(다른 작업의 끝, run의 끝, 사용자의 메시지)이 있을 때 다시 본다.
- 대체하는 결정: "알림은 규칙 하나로 전하고, 끝난 백그라운드 작업이 그것을 따른다 (2026-11-23)"의 달라진 동작
  4번 가운데 "claim이 재시작까지 남고(그동안 `wakes`는 false다) 재시작 때 풀린다" 부분. 그 밖은 그대로다.
- 확인: `packages/memory-agent/tests/agents/unstarted-followup.test.ts`(모델을 준비하지 못해 시작하지 못한
  자동 run 뒤에 알림 행이 다시 기다리고, 다음 run이 그 끝을 전한 것으로 적는다).

구현: 계획 036.

## 답을 못 받은 orchestrator 메시지는 요청을 줄일 때도 빼지 않는다 (2026-11-25)

- 계기: 앱이 모델에게 알릴 것(끝난 작업, 다른 대화가 남긴 메시지)은 대화에 orchestrator 메시지로 들어간다.
  모델은 그 메시지가 실린 요청을 받아야 그 알림을 안다. 요청을 줄일 때 늘 보내는 메시지는 진행 중인 run을
  시작한 메시지, 최신 사용자 턴 두 개, run의 최근 10 step이었다. 모델이 아직 답하지 않은 orchestrator 메시지는
  거기에 없었다. 알림을 넣은 run의 모델 호출이 실패한 뒤 아주 긴 메시지가 오면, 그 알림은 한 번도 보내지 않은
  채 빠질 수 있었다.
- 사용자(2026-11-25): "메세지를 보내는즉시 트리거 메세지가 요약되면 난감하긴할것같은데 고려해서만들어야될듯"
- 결정: 모델의 마지막 답 뒤에 있는 orchestrator 메시지는 요청을 줄일 때도 그대로 보낸다. 실패하거나 취소된
  답은 답으로 치지 않는다. 모델이 답한 뒤에는 다른 메시지와 같은 규칙으로 빠질 수 있다.
- 코드: `packages/memory-agent/src/agent/compaction.ts`의 `alwaysSent`. 저장된 대화는 바뀌지 않는다.
- 관련: 계획 037은 알림 메시지 뒤에 모델의 답이 있으면 그 알림을 전한 것으로 적게 바꾼다. 이 항목이 그 기준을
  받친다.
- 알려진 드문 경우: 답으로 치는 기준은 "실패 표시가 없는 assistant 메시지"다. 모델을 부르지 않고 대화에 붙는
  assistant 메시지(그림 만들기)나, 모델을 바꿀 때 글로 바뀌어 실리는 실패한 답이 뒤에 있으면 그 앞의
  orchestrator 메시지는 이 규칙으로 지켜지지 않는다.
- 확인: `packages/memory-agent/src/agent/compaction.test.ts`의 "never leaves out the orchestrator's messages the
  model has not answered"(모델 호출이 실패한 run이 남긴 알림 메시지는 뒤에 아주 긴 사용자 메시지가 와도 보내고,
  이미 답한 알림 메시지는 다른 메시지처럼 빠진다).

구현: 계획 038.

## 알림은 대화에 한 번 넣고, 모델이 답하면 전한 것으로 적는다 (2026-11-25)

- 계기: "알림은 규칙 하나로 전하고, 끝난 백그라운드 작업이 그것을 따른다 (2026-11-23)"의 1번과 2번은 알림을
  잡은 run이 어떻게 끝났는지를 기준으로 삼았다. 그 기준은 두 군데에서 실제와 어긋났다. (1) 실패하거나 취소된
  run도 알림 메시지를 대화에 저장하고, 다음 요청은 그 메시지를 다시 보낸다. 그래서 돌려준 알림이 새 메시지로
  한 번 더 들어가 모델이 같은 알림을 두 번 봤다. (2) 모델이 알림에 이미 답한 뒤 run이 실패해도 알림을
  돌려줬다. 그리고 그 기준을 지키려면 run이 끝나는 길마다 정리 코드가 필요했다(run의 끝, 시작하지 못한 run,
  재시작). 계획 036이 빠진 길 하나를 메웠다.
- 사용자(2026-11-25): "여기서 들었다의 기준이 머인지봐야되, 모델에게 채팅통해서 전달하는거하고 다른거아냐?",
  "메세지를 보내는즉시 트리거 메세지가 요약되면 난감하긴할것같은데 고려해서만들어야될듯"
- 결정: 2026-11-23 항목의 1번과 2번을 아래로 바꾼다. 3번(사용자가 멈춘 대화는 사용자의 다음 메시지가 올
  때까지 알림을 받지 않는다)은 그대로다.
  1. 알림은 대화에 메시지로 한 번 넣는다. 그 메시지는 자기가 전하는 알림의 id를 가진다
     (`StoredUserMessage.toldNotifications`). run이 가진 대화에 그 id가 있으면 다시 넣지 않는다.
  2. run이 끝나 대화를 저장한 뒤에 전한 것으로 적는다(`state`가 `delivered`). run이 `completed`나
     `interrupted`로 끝났으면 그 대화가 전하는 알림을 모두 적는다. 실패하거나 취소됐으면 그 메시지 뒤에 모델의
     답이 대화에 있는 것만 적는다. 실패하거나 취소된 답(`stopReason`이 있는 답)은 답으로 치지 않는다.
  3. 메시지가 대화에 없으면 다음 run이 다시 넣는다. 시작하지 못한 run과 저장하기 전에 죽은 run이 그렇다.
  4. 앱을 다시 시작할 때 알림을 따로 정리하지 않는다.
- 달라진 동작:
  - 모델 호출이 실패한 run 뒤에 같은 알림이 새 메시지로 다시 들어가지 않는다. 대화에 남은 메시지가 다음
    요청에 실려 가고, 모델이 답하면 그때 전한 것으로 적는다.
  - 모델이 답한 뒤 실패한 run의 알림은 전한 것으로 남는다.
  - 대화를 깨울 알림이 있는지(`wakes`)는 전한 것으로 적을 때까지 true다. 자동 run은 마지막 run이
    `completed`일 때만 시작하므로(`chat.ts`), 실패한 run 뒤에 자동으로 다시 시작하지 않는 것은 전과 같다.
  - 이 방식으로 바꾸기 전에 저장된 알림 메시지에는 id가 없다. 그때 기다리던 알림은 한 번 더 들어갈 수 있다.
- 코드: 알림 표에서 `claimed_run_id`, `claimed_at` 열과 인덱스 `orchestrator_notifications_claimed`를 지웠다
  (`notificationClaimsDropMigration`: 죽은 프로세스가 남긴 claim은 옛 재시작 정리와 같은 기준으로 한 번
  정리한다). `OrchestratorNotifications`에서 `claim`, `release`, `deliverClaimed`, 시작할 때의 claim 정리를
  지우고 `untold`(대화가 아직 전하지 않은 행)와 `heard`(모델이 답한 행을 전한 것으로 적는다)를 뒀다. 대화에서
  읽는 일은 `packages/memory-agent/src/agent/orchestrator-message.ts`의 `toldIn`이 한다.
- 아직 이 방식이 아닌 것: 끝난 하위 작업(`parent_notifications`)과 보드의 호출. 그래서 `AgentChat.start`의
  finalizer(계획 036)는 끝난 하위 작업을 돌려주려고 남아 있다.
- 내 기본값(사용자가 정한 것이 아니다): 모델이 아무것도 쓰지 않고 `completed`로 끝난 run도 그 대화가 전하는
  알림을 전한 것으로 적는다. 모델 호출이 성공했고, 그렇게 하지 않으면 깨울 알림이 남아 자동 run이 되풀이된다.
- 알려진 드문 경우 둘. (1) run이 끝날 때 전한 것으로 적는 쓰기가 실패하면(경고를 적고 넘어간다) 깨울 알림이
  남아 자동 run이 한 번 더 시작한다. 그 run이 끝날 때 바로잡는다. (2) 그림 만들기(`AgentChat.recordImage`)는
  모델을 부르지 않고 assistant 메시지를 대화에 붙인다. 답을 못 받은 알림 메시지 뒤에 그것이 붙고 다음 run이
  실패하면, 모델이 받지 못한 알림이 전한 것으로 적힌다. 메시지는 대화에 남아 다음 요청에 실려 간다.
- 요청을 줄일 때 답을 못 받은 알림 메시지를 빼지 않는 것은 계획 038이 한다.

구현: 계획 037.

## 벡터 읽기는 색인이 든 소유로 후보를 만들고 hit만 SQLite로 확인한다 (2026-11-26)

`docs/vector-index-design.md` 1단계다. 읽기마다 허용 프로젝트의 모든 node를 SQL로 훑어 허용 목록을 만들던
단계(candidate SQL, 실제 앱에서 50–622ms)를 없앴다.

- 색인(`VectorIndex`)이 벡터마다 부모 node seq와 그 node를 가진 것을 든다. 가진 것은 대화이고, 대화 밖 node(topic)만
  프로젝트다. worker가 열릴 때 한 번, add 뒤마다 그 벡터들만 읽기 세션으로 읽는다(`attachOwners`).
- 대화로 묶는 이유: 가져오기의 fold는 대화째로 프로젝트를 옮기고 대화 id는 바뀌지 않는다. 대화 밖 node를 가진
  프로젝트는 fold하지 않는다. 그래서 다시 임베딩하지 않아도 옮긴 뒤 새 프로젝트에서 찾는다. 설계 문서의 "fold면
  `node_vectors`를 지워 다시 임베딩"은 필요 없어졌다.
- 읽기: 허용 프로젝트의 대화를 `sessions`에서 읽고, 그 대화들과 프로젝트가 가진 벡터로 허용 목록을 만든다. 매
  라운드 부모마다 가장 높은 hit 하나를 같은 스냅샷에서 확인한다. 조건은 전의 candidate SQL과 같다. 떨어진 hit은
  목록에서 빼고 다시 읽는다. 정확성은 지금처럼 SQLite가 판정하고, 확인 비용은 k에 비례한다.
- 설계와 다른 점: 설계는 "비트 연산으로 slot 마스크"라고 했지만 `IdMapIndex`는 id 목록만 받는다. 목록을 메모리에서
  만들고, 마스크는 turbovec이 만든다. 마스크가 색인 전체 크기에 비례하는 것은 2단계(segment)에서 없어진다.
- 지움 기록을 메모리에 바로 반영하는 일은 이번에 넣지 않았다. 떨어질 hit은 확인이 거르고, 평소 그런 hit은 드물다.
- 측정(2026-11-26, 이 머신, 실제 DB를 읽기 전용으로, 벡터 98,411개, k=48): 소유 읽기 185ms(시작할 때 한 번).
  허용 목록 만들기는 가장 큰 프로젝트(55,566개) 2.5ms, 모든 프로젝트 5ms. 같은 범위의 전 candidate SQL은
  약 420ms. hit 확인은 0.3–0.6ms.

## 벡터 색인은 바뀐 것만 저장하고, 프로젝트 partition은 미룬다 (2026-11-26)

`docs/vector-index-design.md` 2단계를 바꿨다. 근거는 그 문서의 "2단계를 바꾼 이유"에 있다.

- 저장: `VectorIndex.save`가 turbovec `IdMapIndex::sync`로 바뀐 행과 지움만 붙인다. 처음 save만 전체를 쓴다.
  worker의 `.tmp` 쓰기와 rename은 없어졌다. 실제 색인(98,411개, 40MB)에서 전체 쓰기는 37–60ms, 증분 저장은
  약 5ms이고 색인 크기와 상관없다. 어느 바이트에서 멈춰도 다음 load는 앞 save를 읽는다.
- 프로젝트 partition과 seq segment는 하지 않는다. 마스크 검색이 허용 slot 없는 묶음을 건너뛰어 한 프로젝트
  읽기가 이미 그 프로젝트 크기를 따른다(가장 큰 프로젝트 4.3ms, 둘째 1.2ms, 전체 12ms). segment 합치기에
  쓰려던 `from_parts`는 `IdMapIndex`에 없다. 지움이 쌓여 프로젝트 읽기가 전체 크기를 따라가기 시작하면 다시 본다.
- 시작할 때 소유 읽기: 벡터 1만 개가 넘으면 node를 seq로 하나씩 찾지 않고 `node_vector_chunks`와
  `nodes_session`을 훑는다. 1단계의 방식은 캐시가 빈 3.3GB DB에서 3.6–7.9초였다(앞 항목의 185ms는 데워진
  상태였다). 훑기는 같은 조건에서 처음 1.4초, 다시 읽으면 145ms였다.

## 하위 작업의 상태 알림을 orchestrator notifications에 둔다 (2026-11-26)

- 계기: 사용자가 알림 넷(끝난 하위 작업, 끝난 백그라운드 작업, 다른 대화가 남긴 메시지, 보드의 호출)이 규칙
  하나를 따른다고 정했다(2026-11-23). "알림은 대화에 한 번 넣고, 모델이 답하면 전한 것으로 적는다
  (2026-11-25)"가 그 규칙을 바꿨고, 끝난 백그라운드 작업과 다른 대화가 남긴 메시지가 따른다. 하위 작업의 상태
  알림은 표 `parent_notifications`에서 옛 방식으로 돌았다. run이 읽는 순간 전한 것으로 적고, 실패하면
  되돌리고, 재시작할 때 따로 되돌렸다. 실패한 run 뒤에 같은 알림이 새 메시지로 한 번 더 들어갔다.
- 결정: 하위 작업의 상태 알림을 `orchestrator_notifications`에 둔다. 보낸 쪽은 `task`, payload의 태그는
  `TaskStatus`다. 2026-11-25의 규칙을 그대로 따른다.
- 코드:
  - 표 `parent_notifications`를 없앴다(`taskStatusNotificationsMigration`). 옛 행은 옮겼다. `completed`나
    `interrupted`로 끝난 run이 들은 행은 전한 것으로, 나머지는 기다리는 것으로 옮겼다(2026-11-23의 기준. 계획
    037의 단계와 같다). 대화가 없어진 행은 옮기지 않았다.
  - 알림의 id는 한 번만 넣으려고 쓰던 키(`attempt:<attempt id>:<kind>` 등)다.
  - `WorkTraceStore`에서 `consumeParentNotifications`, `releaseParentNotifications`,
    `wakingParentNotificationSessions`, 시작할 때의 되돌리기를 지웠다. `notifyParent`는 상태를 적는
    transaction 안에서 알림을 넣는다(`taskStatusWrites`).
  - `AgentChat.start`의 finalizer(계획 036)를 지웠다. 되돌릴 것이 없다.
- 달라진 동작:
  - 모델 호출이 실패한 run 뒤에 같은 알림이 새 메시지로 다시 들어가지 않는다.
  - 사용자가 멈춘 대화는 사용자의 다음 메시지가 올 때까지 하위 작업의 알림도 받지 않는다. 전에는 승인 뒤에
    이어 도는 run처럼 사용자 메시지 없이 도는 run이 받았다. 2026-11-23의 3번과 같아졌다.
  - 재시작한 뒤에 `interrupted`(승인 대기)로 멈춘 run이 들은 알림을 다시 넣지 않는다. 전에는 하위 작업의
    알림만 `completed`가 아닌 run이 들은 것을 모두 되돌렸다.
  - 한 메시지 안에서 알림의 순서가 넣은 순서가 아니라 넣은 시각, 그다음 id의 순서다. 같은 밀리초에 넣은 둘은
    id의 글자 순서로 나온다.
  - 이 방식으로 바꾸기 전에 저장된 알림 메시지에는 id가 없다. 그때 기다리던 알림은 한 번 더 들어갈 수 있다.
- 내 기본값(사용자가 정한 것이 아니다): 부르는 쪽의 도구 결과가 이미 전하는 상태 변화
  (`transitionAttempt`의 `deliveredImmediately`)는 알림으로 남기지 않는다. 전에는 처음부터 전한 것으로 적은
  행을 남겼고, 그 run이 실패하거나 앱이 다시 시작하면 그 행도 되돌려져 다음 run에게 전해졌다. 지금 코드에서
  해당하는 것은 없어진 subagent의 재시도를 거두는 `stopped` 하나다(`subagents.ts`의 "Subagent no longer
  exists").
- 아직 이 방식이 아닌 것: 보드의 호출. (계획 040이 옮겼다. 아래 "보드의 호출을 orchestrator notifications에
  둔다".)

구현: 계획 039.

## 기억 읽기는 owner 옆 reader worker 둘이 맡고, 갱신을 기다리지 않는다 (2026-11-27)

`docs/vector-index-design.md` 3단계를 바꿨다. 근거는 그 문서의 "3단계를 바꾼 이유"에 있다.

- native worker 하나가 명령을 한 번에 하나씩 돌려, 읽기가 add·save·lexical commit·coverage count와 다른 읽기
  뒤에 한 줄로 섰다. 이제 DB가 있으면 reader worker 둘이 `memory-search`와 `memory-coverage`를 맡는다. reader는
  owner가 private owner key로 공유한 벡터·lexical 색인을 같은 프로세스 안에서 그대로 읽고, SQLite 연결은 따로
  가진다. 색인을 바꾸는 명령은 owner만 받는다.
- 벡터 색인과 소유 표는 Rust `RwLock` 하나에 있다. 읽기는 허용 목록과 벡터 단계 동안만 쥔다. turbovec이 색인에
  없는 id를 허용 목록에서 거부하므로 둘이 같은 잠금 안에 있어야 한다.
- 읽기는 publication gate를 기다리지 않는다. hit 확인이 commit 전 벡터를 거른다. gate는 갱신끼리의 순서와 실패
  뒤의 멈춤만 지킨다. snapshot pin 신호와 그 polling 루프는 지웠다.
- thread pool 대신 worker를 쓴다. libuv pool은 프로세스의 파일 I/O와 같이 쓰고, JS로 된 coverage count는 Rust
  thread로 옮길 수 없다.
- 실제 DB 사본(벡터 99,507개)에서 읽기 하나 26–37ms, 8개 동시 112ms(한 줄이면 약 230ms), coverage 옆 읽기
  25ms. reader마다 메모리를 약 100MB 더 쓴다. reader 하나의 치명 실패는 지금처럼 owner 전체를 다시 열게 한다.
- 기한 안에서 일부만 읽고 돌려주는 것은 4단계(후보 좁히기)로 옮겼다.

## 보드의 호출을 orchestrator notifications에 둔다 (2026-11-26)

- 문제: 보드가 모델(planner)을 부르는 호출은 프로세스 메모리 두 곳에만 있었다. 루프가 마지막으로 알린
  상황(`announced`)과 run이 아직 가져가지 않은 이유(`kanbanAttention`)다. 자동 run은 호출을 지우고 시작해서,
  시작을 거절당하면 호출이 사라지고 보드가 멈췄다. 앱을 다시 시작하면 같은 상황을 다시 알려 planner run이 한
  번 더 돌았고, 그때마다 planner 라운드가 하나 늘었다.
- 결정: 보드의 호출도 다른 알림과 같은 규칙을 따른다("알림은 대화에 한 번 넣고, 모델이 답하면 전한 것으로
  적는다 (2026-11-25)").
  - 루프는 상황이 바뀌면 호출을 `orchestrator_notifications`에 남긴다(보낸 쪽 `board`, payload `BoardCall`,
    전달 값 `wake`). 그 Goal의 아직 기다리는 호출은 지운다. 기다리는 호출은 Goal마다 많아야 하나이고 보드가
    지금 필요로 하는 것을 말한다. 알릴 이유가 없어지면 기다리는 호출도 없다.
  - 루프가 마지막으로 본 상황은 Goal의 행에 남긴다(`kanban_goals.planner_situation`). 호출과 한
    transaction으로 쓴다. 다시 시작한 owner는 같은 상황을 다시 알리지 않고 라운드도 세지 않는다. 사용자가
    말하면(`resumePlanner`) 비워서 다음 look이 다시 알린다.
  - 보드 run은 호출을 지우지 않고 읽는다. 호출을 전하는 메시지가 호출의 id를 가진다
    (`toldNotifications`). run이 끝나면 `ended` hook이 전한 것으로 적는다. 시작하지 못한 run은 아무것도
    바꾸지 않아서 다음에 깨어날 때 다시 시도한다.
  - 앱이 시작할 때 기다리는 호출이 있는 대화를 깨운다. 루프는 같은 상황을 다시 알리지 않으므로 달리 깨울
    것이 없다.
- 그대로 둔 것: 보드의 호출은 보드 run이 시작할 때만 전한다. 사용자가 시작한 run과 알림 run에는 싣지 않는다
  ("두 이유는 받는 쪽이 달라 한 run으로 합치지 않는다"). 사용자가 멈춘 대화와 마지막 run이 끝까지 가지 못한
  대화에는 자동 run을 시작하지 않는다.
- `wakes`는 보드의 호출을 세지 않는다. 보드 run은 큐에 메시지가 있거나 승인이 기다리면 시작하지 않는데,
  그때 `wakes`가 참이면 호출을 전하지 않는 알림 run이 되풀이해 시작한다.
- 달라지는 동작:
  - 다시 시작한 뒤에 모델이 이미 답한 상황으로 planner를 다시 부르지 않는다.
  - 상황이 바뀌어 알릴 이유가 없어지면 아직 전하지 않은 호출을 거둔다. 전에는 낡은 이유로 run이 한 번
    돌았다.
  - 실패한 보드 run이 대화에 남긴 호출은, 그 대화의 다음 run이 끝까지 가면 전한 것으로 적힌다(규칙 2번).
  - Goal을 일시정지하면 아직 전하지 않은 호출을 거둔다. 재개하면 다시 알리고 라운드도 센다.
  - planner 라운드가 한도를 넘으면(`plannerStalled`) 루프 자신의 이유로 기다리던 호출도 거둔다. 사용자가
    말해 다시 셀 때 다시 알린다.
  - 상황과 호출을 한 transaction으로 쓴다. 전에는 메모리의 상황을 먼저 바꿔서, 그 뒤의 쓰기가 실패한 look은
    호출을 잃었다.
  - 상황이 바뀔 때마다 `kanban_goals`의 행을 쓴다(`updated_at` 포함). 전에는 라운드나 met가 바뀔 때만 썼다.
  - 이 버전으로 올린 뒤 첫 look은 지금 상황을 한 번 알린다(`planner_situation`이 비어 있다). 전에 재시작마다
    하던 것과 같다.
- 함께 고친 것: 한도를 넘어 멈춘 보드는 사용자가 대화에 말하면 다시 세기로 되어 있었다
  (`KanbanOrchestrator.resumePlanner`). 그런데 그것을 부르는 곳이 외부 에이전트 대화의 가지에만 있어서, 보드가
  도는 일반 대화에서는 불리지 않았다. 일반 대화의 run이 사용자의 턴으로 시작할 때도 부른다.
- 남은 것: 끝난 Goal의 호출이 기다리는 채로 남을 수 있다. 자동 run은 지금 도는 Goal의 호출만 읽으므로
  전해지지 않고, 대화를 지울 때 함께 지워진다. 그동안 앱이 시작할 때마다 그 대화를 한 번 깨우지만 run은
  시작하지 않는다.
- 구현: 계획 040.

## 사용자의 대기 메시지가 전달 값 MessageDelivery를 쓴다 (2026-11-28)

- 계기: 사용자가 "언제 전달하는가"의 값은 앱의 알림과 사용자 메시지가 같이 쓴다고 정했다(2026-11-23,
  "앱이 모델에게 전할 알림은 orchestrator notifications에 둔다"). 사용자 메시지는 같은 뜻을 요청의
  `mode`(`queue`/`steer`), 상태의 `steered`(참/거짓), 열 `queued_messages.steered`(1/0)로 적고 있었다.
- 결정: 셋 모두 `delivery`로 적고 값은 `interrupt`(끊고 바로)와 `wake`(답이 끝나기를 기다렸다가)다. 타입은
  `UserMessageDelivery`이고 `MessageDelivery`의 두 값이다. `next_run`은 없다. 사용자는 답을 기다리고 있어서
  어차피 시작할 run을 기다리게 두지 않는다.
- 코드: 열 `steered`를 `delivery`로 바꿨다(`queuedMessageDeliveryMigration`. 1은 `interrupt`, 0은 `wake`).
- 달라진 동작: 없다. 화면의 문구도 그대로다.
- 그대로 둔 이름: 답을 끊는 장치(`steerCuts`, `SteerCut`), 하위 agent에게 말을 거는 `steer`(Work Trace),
  어떻게 전해졌는가를 적는 `DeliveryVia`.
- 함께 고친 것: 기다리는 메시지는 2026-11-02부터 종류와 상관없이 서버가 다음 턴으로 보낸다. 주석 셋이
  아직 "`queue` 메시지는 페이지가 보낸다"고 적고 있어서 고쳤다.
- 구현: 계획 041.

## 도구 호출의 실패와 거절은 ToolFailed 하나를 싣는다 (2026-11-28)

- 계기: 도구 호출의 답 `CallResult`에서 실패(`Failed`)와 거절(`Refused`)이 `JsonValue`와 문자열 셋으로
  흩어져 있었다. 만드는 곳마다 모양이 달랐다. loop의 거절은 TanStack AI가 쓰던 `{ error: 글 }`, 권한 리뷰의
  거부는 `{ approved: false, message }`, 도구의 실패는 `{ error: code, cause: tag, detail }`이었다. 권한 리뷰,
  하위 작업의 승인 relay, 되풀이 막기는 거절을 성공(`Returned`)으로 감췄다. 받는 쪽은 `JsonValue`의 모양을
  다시 짐작했다. 사용자가 TanStack은 이미 걷어냈으니 Effect의 `ToolFailed` 하나로 맞추자고 정했다.
- 결정: `Failed`와 `Refused`는 `failure: ToolFailed` 하나를 싣는다. 모델이 읽는 결과(`failureResult`),
  저장되는 tool 메시지의 `error`(`code`), 기록하는 글(`message`)이 모두 그 하나에서 나온다. 돌기 전의 거절은
  모두 `Refused`이고 `failure.refused`가 참이다. hook도 거절을 `Returned`로 감추지 않는다.
- code: loop의 거절은 `unknown_tool`, `tool_not_discovered`, `tool_call_cancelled`, `invalid_arguments_json`,
  `user_declined`, `invalid_input`, `changed_since_asked`. 권한은 `blocked_by_permission_review`,
  `user_denied`, `permission_review_missing`(`permissions/refusals.ts`). 되풀이 막기는 `repeated_tool_call`,
  끊긴 응답은 `response_incomplete`.
- 달라진 동작:
  - 모델은 모든 실패와 거절을 `{ "error": code, "cause": tag, "detail": 글 }`로 읽는다. detail의 글은 전과
    같다.
  - 저장되는 tool 메시지의 `error`가 언제나 code다. 화면은 `error`가 있는지만 보므로 그대로다.
  - 권한 리뷰가 막거나 거부한 호출, 되풀이 막기가 거절한 호출이 실패로 저장되고(`error`가 있다), 화면에서도
    실패로 보인다. 사용자가 승인을 거절한 호출과 같다. 전에는 성공으로 저장되고 보였다.
  - memory 기록에서 실패와 거절의 글은 `code: detail`이다.
- 그대로 둔 것: 이미 저장된 tool 메시지는 옛 모양 그대로다. `loop/resume.ts`의 거절(TanStack과 같은 code와
  글)은 페이지와의 약속이라 따로 둔다. 프로그램 안의 호출(`code/`의 `CallReply`)은 이 답을 거치지 않는다.
- 구현: 계획 043.

## 프로그램이 검토 대상 도구를 부르고, 그 코드를 돌기 전에 검토한다 (2026-11-28)

- 계기: 프로그램(`run_code`) 안의 도구 호출은 loop의 문을 지나지 않아, `ask`·`auto` 모드에서는 검토 대상
  도구를 프로그램에서 통째로 뺐다. 직접 부르면 묻지 않는 읽기 전용 명령도 프로그램에서는 부르지 못했다.
- 사용자가 정한 것: 프로그램은 돌 코드를 검토한다. 코드에서 미리 읽을 수 없는 값으로 검토 대상 도구를 부르는
  호출은 거절한다.
- 결정:
  - 검토 대상 도구(`needsApproval`인 도구와 문이 이름으로 잡는 도구)는 코드가 `external_<이름>`을 적은
    프로그램에만 준다. 그런 프로그램의 `run_code`는 문을 지난다. `ask`는 사용자가 코드를 보고 승인하고,
    `auto`는 검토 모델이 코드를 읽고 판단하고, `full`은 바로 돈다. 하위 agent는 부모에게 넘기는 문이 판단한다.
  - 이름을 적지 않은 프로그램은 지금처럼 검토 없이 돈다(`run_code`의 `plan`이 `Ungated`).
  - 도는 중의 검토 대상 호출은 그 도구의 `plan`이 `Ungated`면 바로 돈다. 아니면 인자의 문자열이 모두 코드에
    적혀 있을 때만 돈다. 값과 key를 따로 견준다.
    - 값: 문자열 literal(따옴표 문자열, `${}` 없는 template. escape가 든 것은 빼고)로 적힌 것.
    - key: object literal의 속성이 이름으로 적은 것(`{ text: … }`, 줄여 쓴 `{ text }`, method·getter의 이름)과
      문자열 literal로 적힌 것. `{ [k]: … }`의 key는 그 값이 문자열 literal로 적혀 있을 때만 지난다. 숫자 key,
      구조 분해와 class의 이름은 세지 않는다. 이름으로 적은 key는 값으로는 지나지 않는다.
    - 아니면 그 호출만 `not_reviewed`로 실패하고 프로그램은 계속 돈다. 다시 검토하지 않는다.
  - 코드에 적힌 것은 프로그램이 도는 글(sucrase로 type을 지운 것)을 oxc-parser로 parse하고 그 `Visitor`로
    구문 tree를 돌아 얻는다. 파서: 오류를 값(`errors`)으로 주는 oxc-parser. runtime 패키지로 부른다
    (`requireRuntime`). `errors`가 하나라도 있으면 아무것도 적히지 않은 것이다(oxc는 오류가 있어도 tree를 줄 수
    있다). 검토 대상 도구의 이름을 적지 않은 프로그램은 parse하지 않는다. 이름을 적은 프로그램에서 파서를
    불러오지 못하면 `run_code`가 `code_reader_unavailable`로 실패한다. 주석과 type 자리의 글자, 이어 붙인 값은 세지 않는다. 숫자·boolean·null은 검사하지
    않는다.
- 달라지는 동작: `ask`·`auto` 모드의 프로그램이 `run_command`, 프로젝트 밖 파일 쓰기·지우기, MCP 도구를 부를
  수 있다. 그 이름을 적은 프로그램은 읽기 전용 호출만 해도 돌기 전에 검토를 받는다.
- 바꾸지 않는 것: ts 스킬(`run_skill`)은 검토 대상 도구를 받지 않는다. `save_code_skill`은 `ask`·`auto`의
  프로그램에서 부르지 못한다(저장은 뒤의 실행을 다시 묻지 않게 하는 승인이라 제 카드에서 받는다). run을
  조종하는 도구(`programCallable`의 `false`)는 프로그램이 부르지 못한다.
- 바꾸는 것: "모델이 쓴 TypeScript로 도구를 묶어 부른다"의 "지금 모드에서 묻는 도구는 부르지 못한다"와
  "승인·검토는 묻는 도구를 빼서 지킨다".
- 구현: 계획 044.

## notify_session이 상대 대화를 깨울 수 있고, 서로 깨우는 고리는 막는다 (2026-11-28)

- 계기: 사용자가 다른 대화가 보낸 메시지도 상대 대화를 깨울 수 있다고 정했다(2026-11-21, "T1"). 깨우는 것의
  승인자는 권한 모드가 정한다. 깨우기가 끝없이 이어지는 것은 순환을 감지해 막기로 했다(2026-11-28, 사용자:
  "그냥 circular 를 감지할수 있으면되는거고 노드간의 간선의 순환참조를 감시하는건 충분히 가능해보이는데").
- 결정:
  - `notify_session`의 입력에 `delivery`가 있다. `next_run`(기본값)은 지금처럼 승인 없이 남긴다. `wake`는
    받는 대화의 run을 시작한다.
  - `wake`는 승인이 걸리는 호출이다. `ask`는 보내는 대화에서 사용자에게 묻고, `auto`는 검토 모델이 판단하고,
    `full`은 바로 깨운다.
  - 대화가 보낸 메시지는 깨우든 아니든 지나온 대화의 목록(`path`)을 payload에 가진다. 대화의 지금 사슬은
    자기와, 자기에게 온 메시지 가운데 자기의 마지막 사용자 턴 뒤에 만들어진 것의 `path`를 합친 것이다(전해진
    것도 센다). 사슬에 있는 대화를 깨우려는 호출은 고리다. 깨우지 않고 `next_run`으로 남기고 모델에게 그렇게
    알린다. 승인도 묻지 않는다.
  - 깨우지 않는 메시지도 사슬에 넣는 까닭: 낮춰진 메시지를 받은 대화가 하위 작업의 끝으로 다시 돌 때 그
    메시지를 읽고 상대를 다시 깨우면 사람 없이 끝없이 돈다.
  - 그래서 B가 A에 무엇이든 보낸 뒤에는 사용자가 A에 말할 때까지 A가 B를 깨우지 못한다. 남길 수는 있다.
  - 사용자가 그 대화에 말하면 그 대화의 사슬이 끊긴다. 그 뒤의 일은 사용자가 시킨 것이다.
- 대체하는 결정: "대상 세션의 다음 run에 전달한다"(2026-11-13)의 "세션에 대기 dispatch만 있으면 run을 자동으로
  기동하지 않는다". `wake`로 남긴 것은 기동한다. "세션 dispatch는 표에 영속으로 저장한다 (2026-11-13)"의
  "승인 게이트(`gatedToolNames`) 대상도 아니다"도 대체한다: `wake`는 게이트의 대상이다.
- 달라지는 동작 하나 더: `ask`·`auto` 모드에서 `external_notify_session`을 적은 프로그램은 `next_run`으로만
  남겨도 돌기 전에 승인이나 검토를 받는다(검토 대상 도구의 이름을 적었기 때문이다).
- 조언자가 정한 기본값(사용자가 바꿀 수 있다): 고리는 거절하지 않고 `next_run`으로 낮춘다. 승인은 보내는
  대화에서 묻는다(하위 agent가 부르면 부모 대화로 넘겨 묻는다). 지금 run을 시작할 수 없는 받는 쪽(run이 한
  번도 없던 대화, 마지막 run이 끝까지 가지 못한 대화, 외부 에이전트 대화, 보관된 대화, 모델이 없는 대화)에도
  `wake`로 남기고, 그 대화의 다음 사용자 run이 전한다.
- 프로그램(`run_code`)의 호출: `ask`와 `auto` 모드에서 `notify_session`을 적은 프로그램은 돌기 전에 코드를
  검토받는다. `next_run`은 만든 글로도 남기고, `wake`는 인자의 문자열 값과 key가 모두 코드에 적혀 있을 때만 깨운다(값 `"wake"` 포함. "프로그램이 검토 대상 도구를
  부르고, 그 코드를 돌기 전에 검토한다"의 규칙). `full` 모드에서는 그대로 부른다.
- 남은 것: 판단 대기 함(R2)이 생기면 `ask` 모드의 승인이 거기에도 뜬다. 지금은 보내는 대화의 승인 카드다.
- 구현: 계획 042.

## 기다리는 알림을 대화의 입력창 위에 읽기 전용으로 보인다 (2026-11-29)

- 결정(사용자 선택 A): 앱이 모델에게 전할 알림(끝난 작업, 다른 대화가 남긴 메시지, 칸반 보드의 호출) 가운데
  아직 대화에 들어가지 않은 것을 입력창 위, 사용자의 대기 메시지 자리에 보인다. 접힌 줄은 "다음 답에 함께 전할
  알림 N개"이고, 펼치면 보낸 쪽과 요약이 보인다. 읽기 전용이다.
- 까닭: 전해진 알림은 대화에 말풍선으로 보이지만 기다리는 알림은 어디에도 보이지 않았다. 다른 대화가 "다음
  run에"로 남긴 메시지는 사용자의 다음 메시지에 예고 없이 함께 들어갔다.
- 보이는 것: `orchestrator_notifications`의 기다리는 행 가운데 저장된 대화의 메시지가 `toldNotifications`로
  말하지 않은 것. 보드의 호출은 그 대화가 지금 돌리는 Goal의 것만.
- 답을 쓰는 run이 있는 동안에는 보이지 않는다. run은 모델을 부르기 전마다 기다리는 알림을 대화에 넣고, 그
  메시지는 run이 저장할 때까지 저장된 대화에 없다.
- 새로 고침: session event topic `notifications`를 더했다. `notify_session`이 메시지를 남기면 받는 대화에
  publish한다. 화면의 query는 `notifications`, `run-state`, `subagents`를 따른다.
- 고르지 않은 것: 기다리는 알림 지우기(B). 끝난 작업의 알림을 지우면 모델이 그 끝을 모르게 된다. 화면을
  만들지 않기(C).
- 미룬 것: 사이드바에서 대화마다 알림 수를 보이는 것. 판단 대기 함(R2)과 자리가 겹쳐 그 계획에서 다룬다.

## 판단 대기 함이 도구 승인을 보인다 (2026-11-29)

- 결정(사용자, 2026-11-21 규칙 R2): 실행이 멈춰서 사람을 기다리는 것은 종류와 관계없이 판단 대기 함에 모두
  보인다. 지금 열려 있는 대화의 것도 보인다. 사용자: "어쨌든 그것도 같은 곳에서 승인받아야 하니까."
- 이번에 넣은 것: 메인 대화의 도구 승인과, 카드 에이전트·서브에이전트·외부 에이전트가 중계한 도구 승인.
  함은 그동안 카드 판단과 새 카드 승인만 셌다. 다른 프로젝트의 보드가 도구 승인 때문에 멈춰도 함에서 알 수
  없었다.
- 중계된 승인은 함에서 승인하거나 거절한다. 대화의 승인 카드와 같은 카드로 도구 이름, 인자, 묻는 까닭을
  보인다.
- 메인 대화의 승인은 함에 보이고 그 대화로 가게 한다. 함에서 답하지는 못한다: 답은 그 run의 요청을 한꺼번에
  답하며 새 run을 시작하는 일이고, 그 응답은 그 대화의 답 stream이다. 뒤의 계획에서 다룬다.
- 읽기: `GET /api/projects/:project/approvals`. 보관하지 않은 대화의 것만, 오래된 순. 메인 대화의 것은 run
  하나가 한 건이다.
- 남은 것: 처음 Plan의 승인(`ask`), 부작용 불확실 확인.

## 끊긴 실행은 사람에게 묻지 않고 이어 간다 (2026-11-29, 방향만 정함)

- 결정(사용자): 끊긴 서브에이전트 작업의 "다시 시도" 버튼과 "끝났는지 알 수 없는 도구 실행이 있습니다" 확인을
  없애는 방향으로 간다. 구현은 아직 없다. 조사한 뒤 계획으로 쓴다.
- 바깥 원인으로 끊긴 작업(연결 끊김, 서버 종료)은 자동으로 이어 간다. 판단 대기 함에 올리지 않는다.
- 끝났는지 모르는 도구 호출은 서버가 다시 실행하지 않는다. 그 호출의 결과 자리에 "결과를 알 수 없음, 다시
  하기 전에 상태를 확인할 것"을 넣어 모델에게 돌려준다. 모델이 상태를 확인하고 필요하면 그 호출을 다시 낸다.
  다시 낸 호출은 평소의 승인을 거친다(`ask`는 사용자, `auto`는 검토 모델).
- 그 전에 줄이는 것: 서버가 종료 신호를 받으면 돌던 서브에이전트와 도구를 멈추고 결과를 기록한다. 다시 뜬
  뒤에 확인할 수 있는 도구(파일 쓰기, 명령 실행의 종료 코드와 출력 파일)는 서버가 확인해 결과를 정한다.
- 재시도를 횟수로 끊지 않는다. 원인(바깥 원인만 자동)과 진행(지난번보다 나아가지 못하고 같은 자리에서 다시
  끊기면 멈추고 부모 대화에 실패로 알림)으로 가른다.
- 계기: 사용자는 경고를 읽지 않고 "다시 시도"를 눌러 왔다. 경고가 무엇을 확인할지 말하지 않아 가릴 근거가
  없다. 상태를 실제로 확인할 수 있는 쪽은 모델이다.
- 약점: `full`에서는 모델이 확인 없이 다시 실행해도 아무도 보지 않는다. `full`은 원래 묻지 않는 모드다.
- 메인 대화와 카드도 같은 방식으로 한다(사용자: "A"). 메인 대화의 "확인했으니 이어서 진행"과 카드의
  `UncertainSideEffect` 판단(이어서 진행 / 다시 시도 / 카드 멈춤)을 없앤다. 부작용 불확실 확인은 제품에서
  사라지고 사람은 평소의 도구 승인만 본다. 버린 안(B): 서브에이전트만 바꾸고 둘은 지금처럼 묻기. 같은
  상황을 셋 중 둘만 묻게 된다.
- 앞선 결정과의 관계: 2026-10-14 "승인된 Plan의 서버 자동 진행"의 고침(메인 대화는 확인 버튼으로 이어
  감)과 2026-10-18 "칸반 human_decision 대기와 통합 inbox"의 `UncertainSideEffect` 선택지를 바꾼다. 구현될
  때까지 그 둘은 지금처럼 돈다.
- 알고 받아들인 것: `full` 프로젝트의 카드는 지켜보는 사람 없이 돈다. 지금은 카드가 멈춰서 사람이 보게
  되지만, 바꾼 뒤에는 모델이 불확실한 호출을 다시 실행해도 아무도 보지 않는다.
- 판단 대기 함: 부작용 불확실 확인은 함에 새로 넣지 않는다. R2의 남은 것은 처음 Plan의 승인(`ask`)이다.
- 서버가 다시 뜨면 끊긴 서브에이전트는 혼자 이어 간다 (2026-12-02). 부모 대화를 깨우지 않고, 부모 대화의
  모델·도구·권한 설정으로 서버가 서브에이전트를 다시 띄운다. 끝나면 평소처럼 결과가 부모에게 간다. 버린 안:
  부모 대화가 다음에 돌 때 이어 가기(일반 대화는 재시작 뒤 깨어나지 않아 사용자가 말을 걸 때까지 멈춰 있다).
  사용자: "A". 서버를 정상 종료할 때(종료 신호) 돌던 서브에이전트도 "취소"가 아니라 강제 종료와 같이 "끊김"으로
  남겨 다음 시작 때 이어 간다. 연결 끊김(provider 실패)의 자동 재시도는 진행이 없으면 멈추는 규칙과 함께 한다.
  멈출 규칙 없이 provider가 계속 죽어 있으면 끝없이 다시 돌기 때문이다.
- 서버가 다시 뜨면 끊긴 일반 대화(Goal이 없는 메인 대화)도 혼자 이어 간다 (2026-12-04). 이번 시작에서 끊긴
  run만 이어 가고, 새 run은 끊긴 호출 알림을 받는다. 서브에이전트가 끝나면 부모 대화는 마지막 run이 끊겼어도
  깨어난다. 버린 안: 일반 대화는 사용자가 말을 걸 때까지 두기(서브에이전트, Goal과 다르게 움직인다).
  사용자: "혼자 이어 감".
- 진행은 대화에 저장된 단계 수로 잰다 (2026-12-04). 바깥 원인으로 끊긴 run을 다시 돌린 시도가 지난 시도보다
  단계를 하나도 더 저장하지 못하고 끊기면 멈추고 실패로 알린다. provider에 요청을 보내지 못한 실패도 예외가
  아니다. 잠깐 기다렸다 한 번 더 보내고, 또 끊기면 멈춘다. 횟수나 시간 한도를 두지 않는다(Goal의 보내지 못한
  요청 재시도에 있던 24시간 한도도 이 규칙으로 바꾼다). 버린 안: 보내지 못한 요청은 provider가 돌아올 때까지
  기다리기(멈추는 규칙이 없어진다). 사용자: "저장된 단계 수, 예외 없음".
- 카드는 바깥 원인으로 끊긴 것만 이 규칙으로 이어 간다 (2026-12-04). 그런 끊김은 실패 사다리의 횟수에 세지
  않는다. 모델이나 작업 자체의 실패는 지금 사다리(다시 함, 기다렸다 다시 함, 계획 다시 짜기, 사람에게 묻기)를
  그대로 둔다. 큐 배달의 3번 한도는 없앤다. 버린 안: 사다리 전체를 진행 규칙으로 바꾸기, 카드는 그대로 두기.
  사용자: "바깥 원인만 새 규칙".
- 카드 agent가 run을 남기기 전에 끊긴 배달도 같은 규칙이다 (2026-12-05, 계획 061). 첫 배달이 끊기면 다음
  배달이 이어 가고, 다시 배달된 배달이 run을 남기지 못하고 또 끊기면 다음 배달은 agent를 부르지 않고 agent
  실패(`not_started`)로 사다리에 들어간다. 059가 없앤 3번 한도가 막던 끝없는 재배달을 횟수 없이 막는다.
- 사용자: "다시시도하면 그냥 수동얼럿을 매뉴얼하게 재시도하기 버튼을 관성적으로 누르는게 너무 불편하긴했어",
  "몇번째 재시도 이런정책으로 가져가면안될것같게 느껴져", "나만해도 무지성 재시작눌러서 좀 번별력이
  없는것같기도해".
- 끊긴 호출을 알리는 메시지는 대화에 보인다 (2026-11-30). 끊긴 단계의 호출(도구 이름, 인자, 돌려준 결과 /
  실패 / 결과 모름)을 다음 run의 첫머리에 메시지 하나로 모델에게 알리고, 사용자도 대화에서 그 메시지를
  본다. 알림일 뿐이다. 버튼이 없고 답을 기다리지 않으며 판단 대기 함에 넣지 않는다. 버린 안: 모델만 읽게
  하기(모델이 왜 상태를 다시 확인하는지 사람이 알 수 없다). 사용자: "단순 사용자 노티성이라면 A로 할게".
- 기술 선택(2026-11-30): 도구는 모델이 답을 쓰는 중에 실행되므로 끊긴 순간에는 그 호출을 담을 완성된
  assistant 메시지가 없다. 그래서 도구 결과 자리가 아니라 따로 메시지로 알린다. 단계가 끝날 때마다 대화를
  저장해 잃을 수 있는 것을 끊긴 단계 하나로 줄인다. 실행 직전의 호출은 메인·서브에이전트·카드가 같은 표에
  적는다.
- 바탕을 놓았다 (2026-11-30, 계획 049). 자동으로 이어 가는 동작은 아직 없다.
  - loop는 모델 단계와 resume 단계가 끝날 때마다 대화를 저장한다.
  - loop는 도구를 실행하기 직전에 호출을 `run_tool_calls`에 적는다(대화, 호출 id, run, 도구 이름, 인자).
    도구가 답하면 끝난 방식(`returned` / `failed`)과 모델이 읽는 결과 글을 적는다. 적지 못한 호출은 실행하지
    않고 `call_not_recorded`로 거절한다. `runChat`을 쓰는 run(메인 대화, Goal run, 서브에이전트, 카드)이 모두
    같은 방식으로 적힌다.
  - 줄은 그 단계가 저장될 때 지운다. 표에 남는 것은 저장되지 않은 단계의 호출이다.
  - 같은 대화의 다음 run은 첫 모델 단계 앞에 오케스트레이터 메시지 하나를 대화에 넣는다. 호출마다 이름,
    인자, 그리고 돌려준 결과 / 실패 / 결과 모름 가운데 하나를 적는다. 끝을 남기지 못한 읽기 도구
    (`readOnlyToolNames`)는 "바뀐 것이 없으니 필요하면 다시 부르라"고 적는다. 서버는 어떤 호출도 다시
    실행하지 않는다. 알린 줄은 그 메시지가 저장될 때 지운다.
  - 인자와 결과는 자르지 않는다. 재시도 횟수나 시간 한도를 두지 않는다.
  - 화면은 그 메시지를 오케스트레이터의 메시지로 보이고 "끊긴 도구 호출 N개 알림"이라고 적는다.
  - 기존의 확인 셋(메인 대화의 `uncertainRuns`, 서브에이전트의 다시 시도 경고, 카드의
    `UncertainSideEffect`)과 그 장부(`owner_rpc_operations`, `attempt_pending_tool_calls`)는 아직 그대로다.
    같은 호출이 두 곳에 적힌다. 뒤의 계획이 하나씩 이 바탕으로 옮기고 없앤다. 서브에이전트의 다시 시도 경고는
    계획 051에서 없앴다(2026-12-02). 메인 대화의 `uncertainRuns`는 계획 054에서 없앴다(2026-12-04). 카드의
    `UncertainSideEffect`는 계획 055에서 없앴다(2026-12-04). 두 장부는 아직 그대로다.
- 서버가 다시 뜨면 끊긴 서브에이전트를 서버가 이어 띄운다 (2026-12-02, 계획 050).
  - 대상은 이번 시작에서 끊긴 것으로 정리한 attempt 가운데 대화가 띄운 서브에이전트의 것이다. 작업은
    `resumable`로 두고 부모 대화에 알리지 않는다. 끝나지 않은 도구 호출이 있어도 `blocked`로 두지 않는다.
  - 서버는 대화마다 그 대화의 run이 아이에게 주는 것과 같은 함수로 모델·도구·프롬프트·권한을 만들고, 같은
    작업의 새 attempt를 같은 대화(thread)에서 띄운다. 사람에게 묻지 않는다(`confirmUncertain`). 아이는 첫
    머리에 끊긴 호출을 알리는 메시지를 받는다. 부모 대화는 깨우지 않고, 끝나면 평소처럼 결과가 부모에게 간다.
  - 정상 종료도 같은 길로 간다. 종료 때 대화가 띄운 아이는 attempt와 `subagents` 줄을 고치지 않고 남겨 다음
    시작이 강제 종료와 똑같이 정리한다. 보드 run의 아이는 지금처럼 `cancelled`로 적는다.
  - 예전 시작에서 남은 `resumable` 작업은 이어 가지 않는다(업그레이드 직후 오래된 작업이 갑자기 돌지 않게).
  - 이어 가지 못한 대화(보관됨, 외부 에이전트 대화, 모델 선택 없음, 준비 실패)는 작업마다 부모에게
    `interrupted`로 알리고 작업은 `resumable`로 남는다.
- 서브에이전트의 다시 시도 버튼과 끝나지 않은 도구 호출 확인을 없앴다 (2026-12-02, 계획 051).
  - 작업 카드의 "다시 시도" 버튼, "위험 확인 후 다시 시도", 경고 글이 없다. 앱 API의 작업 변경은 보관·복원·
    삭제만 받는다(`resume` 요청과 그 결과가 없다). 다음 부모 run이 화면의 요청을 가져가 시작하던 길도 없다.
  - 사용자는 부모 대화에 말해 다시 시도하게 한다. 부모 모델의 `resume_subagent`는 묻지 않고 새 attempt를
    띄운다. 끝나지 않은 도구 호출이 있어도 막지 않는다. 아이는 049의 알림 메시지로 끊긴 호출을 안다. 그래서
    아이에게 주는 재시도 메시지에 호출 id 목록을 적지 않는다.
  - `work_tasks.retry_requested_at`, `retry_confirm_uncertain` 열은 남지만 코드가 읽거나 쓰지 않는다. 이미
    저장된 요청은 버려진다. 작업은 `resumable` 등 그대로 남는다.
  - 작업 카드의 `resumable` 글은 "실행이 중단됐습니다."만 남는다.
- 재시작에 끊긴 일반 대화를 서버가 이어 가고, 부모 대화가 알림으로 깨어난다 (2026-12-04, 계획 053).
  - 시작할 때 `chat_runs`를 정리하는 같은 트랜잭션에서, 마지막 run이 `running` 또는 `interrupted`인 대화를
    고른다. 위쪽 대화(서브에이전트 thread가 아님)이고, 앱의 모델이 답하고(외부 에이전트 대화가 아님), 보관되지
    않았고, 그 run을 Goal이 묶지 않은(`workflow_run_bindings`가 없는) 대화만이다. 그 전 시작에서 이미
    `failed`로 바뀐 run의 대화는 고르지 않는다.
  - 고른 대화는 시작 끝에 깨운다. 기다리는 board 호출과 알림이 있으면 그쪽이 먼저 돈다. 그다음 마지막 run이
    아직 그 run이고, execution이 `idle`이고, 알림을 붙잡지 않은 대화에서 서버가 새 run을 시작한다. 이 run은
    사용자 글을 더하지 않고, 오케스트레이터 메시지로 "서버가 다시 시작되어 앞의 답이 끊겼으니 사용자의 마지막
    요청을 대화가 서 있는 자리에서 이어 가라"고 모델에게 준다. 끊긴 호출은 049의 알림이 따로 알린다. 서버는
    어떤 호출도 다시 실행하지 않는다. 한 대화에 한 번만 시도한다. 시작하지 못하면(로그인 없음 등) 사용자가
    다시 보낸다. 사용자가 멈추기를 누르면 이어 가지 않는다.
  - 화면은 run state의 `continuing`이 참인 동안 "끊긴 자리부터 새 실행으로 이어서 진행합니다"를 보인다. 새
    run이 시작되면 사라진다. 오케스트레이터 메시지는 "끊긴 답변 이어서 진행"으로 보인다
    (`OrchestratorNote.next`의 `restarted`).
  - 부모 깨우기: 마지막 run이 `server_restarted`로 실패한 대화는 Goal이 `retrying`이 아니어도 알림 후속
    run을 시작한다. 취소, 승인 대기, 그 밖의 실패로 끝난 run은 지금처럼 깨우지 않는다. `retrying`인 Goal
    대화는 지금처럼 board로만 이어 간다.
  - 정상 종료도 이어 간다 (2026-12-05, 계획 060). 서버를 정상 종료하면(종료 신호) 서비스가 run의 signal을
    `service_shutdown`으로 abort하고, loop는 그 run을 끝내지 않는다. 대화와 쓰던 답만 저장하고 run 행은
    `running`으로 둔다(`endRun`, `ended` hook, `RUN_ERROR` 없음). 다음 시작이 crash 때와 같이 `failed`
    (`server_restarted`)로 바꾸고 이 길로 이어 간다. Goal run도 crash 때의 Goal 정리를 그대로 탄다. 사용자
    취소와 그 밖의 interrupt는 지금처럼 끝낸다(`src/loop/run.ts`의 `stopped`).
- 메인 대화의 "확인했으니 이어서 진행"과 결과 모르는 run의 거절을 없앴다 (2026-12-04, 계획 054).
  - Goal run의 시작, 채팅 요청, 새 Goal 요청이 결과 모르는 run(`run_outcome_uncertain`)이나 원장의 결과 모르는
    작업(`owner_effect_uncertain`)을 이유로 거절하지 않는다. 확인 판(`uncertainRuns`), 그 API, 운영자 읽기
    복구를 읽던 코드도 없앴다. 재시작에 끊긴 Goal run은 결과를 알든 모르든 언제나 `retrying`으로 이어 간다.
  - 남은 거절: 같은 대화의 다른 run이 승인을 기다리면 새 요청을 `approval_pending`으로 받지 않는다. 쓴 run id를
    다시 보내면 `run_id_conflict`다. 같은 대화에 이 서버 프로세스에서 시작 중인데 아직 run 행이 없는 run, 또는
    `running`인 run이 있으면 Goal run의 시작과 채팅 요청을 `run_in_progress`로 받지 않는다. 두 시작(사용자의
    요청과 자동 후속)이 겨룰 때 진 쪽이 사용자 글과 실행 기록을 남기지 않게 한다. 이전 프로세스가 묶고 run을
    시작하지 못한 binding과, 이 프로세스에서 시작하다 끝난 binding은 막지 않는다. 시작 중인지는 서버 메모리의 '시작 중' 집합으로 안다. 시작이 거절·실패로 끝나면 곧바로, run이 돌면 그 출력이 끝날 때 빠진다. 새 Goal 요청은 같은 대화의 다른 run이 돌거나 승인을 기다리면
    `run_active`로 거절한다(`runIds`에 그 run). 새 Goal 요청을 낸 run 자신이 끝나지 않았으면 그 요청은 지금처럼
    `rejected{run_outcome_uncertain}`으로 정산한다. 이것은 원장이 아니라 요청한 run의 상태를 보는 것이다. (2026-12-05, 계획 064)
  - 원장 표(`owner_rpc_operations`)와 `workflow_uncertain_acknowledgements`, `owner_read_recoveries` 표는
    남는다. 카드의 `fencedRun`이 원장을 읽는다. 표는 계획 056이 지운다. (`fencedRun`은 계획 055에서 없앴다.)
- 카드의 결과 모르는 도구 실행 판단을 없앴다 (2026-12-04, 계획 055).
  - 카드를 다시 배달할 때 앞 run이 결과 모르는 도구 호출을 남겼어도 묻지 않고 agent를 돌린다. 판단
    `UncertainSideEffect`, 잡는 이유 `UncertainEffect`, 시도 결과 `Fenced`, 카드의 `fencedRun`과
    `acknowledgeRun`이 없다. 판단 대기 함과 보드에 "결과를 알 수 없는 도구 실행"이 나오지 않는다.
  - 카드의 새 thread(새 세대의 카드 작업, 카드·Goal·결과 검증, merge 해결)는 같은 대화에서 같은 카드·역할의
    앞 thread에 남은 끊긴 호출 줄을 넘겨받는다. 역할은 subagent 이름의 접두(`card-<id>-g`,
    `card-<id>-verify-`, `goal-verify-`, `outcome-<id>-verify-`, `goal-merge-`)로 가린다. 그래서 049의 알림이
    새 thread의 첫 모델 단계에 간다.
  - 저장된 `UncertainSideEffect` 판단은 migration이 답했든 안 했든 지운다(workflow 실행과 그 사실·닫기·후속
    행). 앱은 그 종류를 더 읽지 못하고, 남은 대기는 답할 길도 닫을 길도 없다. 그 판단만 기다리던 카드는
    `ready`로 돌아가 다음 배달이 이어 간다(이 판단의 `continue`와 같은 결과). 카드의 `UncertainEffect` 잡는
    이유는 지우고, 아직 처리하지 않은 `Fenced` 시도는 시작하지 못한 agent 실패(`not_started`)로 읽는다.
  - 원장, `attempt_pending_tool_calls`, `kanban_card_runs.acknowledged_at`의 쓰기와 표는 남는다(계획 056).
- 결과 모르는 호출은 `run_tool_calls`에만 적는다 (2026-12-04, 계획 056).
  - Goal run의 도구 장부(`workflow/tool-ledger.ts`)와 장부를 열지 못할 때의 거절 `goal_ledger_unavailable`이
    없다. 서브에이전트는 도구 호출의 시작과 끝을 attempt의 heartbeat(`Running X` / `Finished X`)로만 남긴다.
    Work Trace의 attempt에 `pendingToolCallIds`가 없다. 시도의 실패 단계는 heartbeat가 `Running `으로
    시작하면 `tool`이다.
  - migration이 표 `owner_rpc_operations`, `owner_read_recoveries`, `owner_read_recovery_revocations`,
    `workflow_uncertain_acknowledgements`, `attempt_pending_tool_calls`와 열 `kanban_card_runs.acknowledged_at`,
    `work_tasks.retry_requested_at`, `work_tasks.retry_confirm_uncertain`을 지운다. 그 행은 함께 버려진다.
- 서버가 끊긴 명령 실행과 파일 쓰기·지우기를 확인해 알림에 적는다 (2026-12-04, 계획 057).
  - 다음 run이 끊긴 호출을 알릴 때, 끝을 남기지 못한 호출마다 서버가 기록과 파일을 읽기만 해서 본 것을
    적는다. 어떤 호출도 다시 실행하지 않는다. DB 표는 바뀌지 않고, 본 것은 알림 메시지에만 들어간다.
  - 채팅 run의 `run_command`, `delegate_to_agent`, `run_skill`은 `background_tasks`의 행으로 확인한다. 행이
    없으면 시작하지 않은 것이고(`run_skill`은 ts skill이 inline으로 돌 수 있어 모른다), 끝난 행은 그 결과,
    재시작이 멈춘 행은 일부만 했을 수 있다고 적는다. 명령을 inline으로 돌리는 서브에이전트는 확인하지 않는다.
  - `write_file`, `delete_file`, `write_outside_file`, `delete_outside_file`은 지금 파일의 sha256을 호출이
    기대한 것과 쓰려던 것에 견준다. 경로는 그 도구와 같은 함수로 해석한다. "쓰려던 내용과 같다/옛 내용
    그대로다"는 파일에서 본 것이지 호출이 성공했다는 뜻이 아니다. 숨긴 값 자리표시가 있는 쓰기는 디스크의
    바이트가 인자와 달라 확인하지 않는다.
  - `edit_file`은 파일이 옛 내용 그대로일 때만 그렇게 적는다. 편집과 확인할 수 없는 도구(MCP, 사용자 도구,
    `run_code`, 원격 검색 등)는 "결과 모름" 그대로다.
- 메인 대화와 Goal run이 바깥 원인으로 끊기면 서버가 다시 돌리고, 저장된 단계 수로 진행을 잰다
  (2026-12-04, 계획 058).
  - 바깥 원인은 run의 실패 code로 가른다(`runtime/shown-failure.ts`의 `cutFromOutside`): provider에 닿지
    못함(`provider_unreachable`), 응답 중 끊김(`provider_interrupted`, subscription의 `ResponseInterrupted`와
    `RequestOutcomeUnknown`에 새로 준 code), provider의 5xx(`provider_failed`), 요청 한도
    (`provider_rate_limited`), 서버 재시작(`server_restarted`). 인증 실패, 할당량 소진, 반복 호출, 컨텍스트
    초과, code 없는 실패, 사용자 취소는 지금처럼 멈춘다.
  - `chat_runs`에 `saved_steps`(단계 끝의 저장마다 하나. 멈출 때의 부분 저장은 세지 않는다)와
    `continues_cut`(서버가 끊긴 run을 이어 가려고 스스로 시작한 run. 053의 이어 가기 run도)을 둔다.
  - run이 바깥 원인으로 끝나면, 그 run이 `continues_cut`이 아니거나 단계를 하나 이상 저장했을 때 서버가
    durable 대기(`ProviderRetryWait`, `providerRetryLimits.initialDelayMs` 2초에 ±20% 흔들림)를 만든다.
    대기가 끝나면 그 대화를 깨우고, 마지막 run이 아직 그 run이면 사용자 글 없이 오케스트레이터 메시지로
    새 run을 시작한다(`InternalFollowup.cut`, 메시지는 "끊긴 답변 이어서 진행"으로 보인다). 끊긴 호출은
    049의 알림이 따로 알린다. 서버는 어떤 호출도 다시 실행하지 않는다. 대기는 재시작을 넘어 남고, 다음
    시작이 이어 기다린다.
  - 대기는 시각이 지나도 끝나지 않고 재시도 run이 시작해 끝날 때 끝난다(2026-12-05). 대기 시각과 재시도
    run의 시작 사이에 재시작해도 다음 시작이 재시도를 시작한다. 재시도 run의 시작이 잠시 거절되면
    (`provider_unavailable`, `run_in_progress`) 같은 길이의 새 대기를 만든다. 그 밖의 거절(로그인 없음 등)은
    대기를 끝내고 멈춘다. 시작하지 못한 재시도는 단계를 저장하지 못하므로 잠시 거절이 이어지는 동안은
    계속 기다린다. 사용자의 새 글과 멈추기가 그 대기를 취소한다.
  - 사용자가 새 글을 보내거나 멈추기를 누르면 대기를 취소하고 다시 돌리지 않는다.
  - 재시작 길도 같은 규칙이다. `continues_cut`이고 단계를 하나도 저장하지 못한 run이 재시작에 끊기면 053의
    이어 가기도, 054의 Goal `retrying`도 하지 않는다. Goal은 execution을 `stopped`(`run_failed`)로 둔다.
    화면은 "재시작됨"(다시 보내기)을 보인다.
  - `retrying`인 Goal은 run 없이 board로만 이어 가므로, 앞선 시작이 둔 `retrying`이 다음 시작까지 남아 있으면
    그사이 Goal의 run이 단계를 하나도 저장하지 않고 이어 가기가 또 재시작에 끊긴 것이다. 그 시작은 이 Goal을
    이어 가지 않고 execution을 `stopped`(`run_failed`)로 둔다(2026-12-05). (2026-12-05 수정, 계획 062)
    `retrying`은 board의 카드 run이 단계를 저장해도 남으므로 위 판단은 진행 중인 Goal도 멈췄다. 이제 앞선
    시작이 둔 `retrying`이 다음 시작까지 남아 있으면, 그 시작은 그사이(`retryAt` 이후에 시작한) 대화의 run이나
    지금 Goal instance의 카드 agent run이 단계를 하나라도 저장했는지 본다(`WorkflowExecution.restartedAgain`).
    저장했으면 이어 가고 `retryAt`을 그 시작의 시각으로 옮긴다. 다음 시작은 그 뒤의 진척만 보므로 진척이
    멈춘 Goal은 언젠가 멈춘다. 저장하지 않았으면 `stopped`(`run_failed`)다. `retrying` 동안에도 board가 부르는
    planner run, 알림 run, 실패 재시도 run은 `ready`인 Goal처럼 돈다. 끊긴 Goal run을 새 run으로 이어 가지는
    않는다. 카드 검증자·결과 검증자·충돌 해결자·서브에이전트 run은 진척에 세지 않는다.
  - Goal의 보내지 못한 요청 재시도(`model/unsent-retry.ts`, 같은 run 안에서 다시 보냄)와 24시간 한도,
    한도에 닿으면 세우던 `external_dependency` blocker, 30분까지 두 배로 늘리던 대기를 없앴다. Goal run도 위의
    길을 쓴다. provider가 다시 시도할 시각(retry-after)은 run의 실패에 실려 오지 않아 쓰지 않는다.
  - 화면: 대기하는 동안 run state의 `providerRetry`(끊긴 run과 시각)가 있고, 채팅은 "공급자 연결 문제로
    답변이 끊겼습니다. 그 시각에 다시 진행합니다"를 보인다(`RunNotice.retrying`). Goal 패널의 "N번째
    재시도" 줄은 없앴다. 멈추면 지금의 실패 글을 보인다.
- (2026-12-04, 계획 059) 서브에이전트와 카드도 바깥 원인으로 끊긴 실행을 진행이 있는 동안 다시 돌린다. 진행은
  058과 같이 run이 저장한 단계 수다.
  - 서브에이전트: 대화가 띄운 자식의 run이 바깥 원인으로 끝나면 실패 이유를 `ProviderUnavailable { code }`로
    남기고, 그 attempt가 서버가 연 attempt가 아니거나 단계를 저장했으면 부모에게 알리지 않고 같은 task의 새
    attempt를 연다. 새 attempt는 바로 `queued`로 적혀 재시작을 넘어 남고, 058과 같은 시간(2초 ±20%)을
    기다린 뒤 돈다. 서버가 연 attempt인지는 그 run의 `continues_cut`이다. 서버가 연 attempt가 단계 없이 또
    끊기면 실패로 부모에게 알린다. 재시작 뒤의 이어 가기도 같은 규칙이고, 이어 가지 않으면 부모에게
    `interrupted`로 알린다. 보드 run의 자식은 보드가 정한다.
  - 카드: 작업 에이전트가 바깥 원인으로 끊기고 run이 진행했으면 `CardFailure.CutOff { code }`로 끝나고,
    `failureStreak`를 올리지 않고 같은 대기 뒤에 같은 카드를 다시 배달한다. 끊긴 run을 이어 가던 run이
    단계 없이 또 끊기면 지금의 agent 실패로 사다리에 들어간다. 모델이나 작업 자체의 실패는 사다리 그대로다.
    재시작 뒤 큐가 같은 시도를 다시 배달할 때도 같은 규칙이다(앞선 배달의 run이 진행하지 못했으면 사다리).
  - 큐 배달 한도(`cardDeliveryLimit = 3`)를 없앴다. handler의 실패는 항목을 끝내므로 다시 배달하는 것은
    충돌과 결과 기록 실패뿐이고, 충돌의 되풀이는 위의 진행 규칙과 사다리가 끝낸다. 읽지 못하는 payload의
    dead-letter와 그 `DeadLettered` 보류, requeue는 남는다. 한도로 이미 dead-letter된 카드는 그대로 둔다.
- (2026-12-05, 계획 063) 카드 검증자, Goal 검증자, 결과 검증자, Goal 충돌 해결자도 같은 규칙이다. 이들의 run이
  바깥 원인으로 끊기고 진행했으면 같은 대기(2초 ±20%) 뒤 새 run으로 다시 돌린다. 끊긴 try를 이어 가던 run이
  단계 없이 또 끊기면 지금의 결과(검증자는 NotFinished, 해결자는 실패)를 낸다. 판정을 기록한 뒤 끊긴 검증자는
  다시 돌리지 않는다. 다시 돌리는 동안에는 카드 사다리, Goal의 VerifyFailed, outcome의 판정 없음, 충돌 해결
  횟수에 세지 않는다. 재시작으로 끊긴 것은 호출자가 이미 처음부터 다시 돌린다. 대기 뒤 세션이 다른 Goal을
  돌리거나 사람이 Work Trace에서 그 task를 멈추거나 지웠으면 다시 돌리지 않는다.

## 판단 대기 함이 승인을 기다리는 Plan을 보인다 (2026-11-29)

- 결정: 판단 대기 함은 승인을 기다리는 Plan도 보인다. 그 대화를 열지 않아도, 다른 프로젝트를 보고 있어도
  Plan이 기다리는 것을 안다(R2: 실행이 멈춰서 사람을 기다리는 것은 종류와 관계없이 함에 보인다).
- 기준은 그 대화의 "승인하고 실행" 버튼과 같다: 그 대화에 도는 run이 없고,
  `workflowActions(state, { running: false }).moves.run`이 `{ allowed: true, intent: "start" }`다. 프로젝트
  권한 모드는 따로 보지 않는다. `auto`·`full`에서는 run이 끝날 때 서버가 Plan을 시작하므로 보통 남지 않는다.
  서버가 다시 떠서 시작하지 못한 Plan은 실제로 사용자를 기다리므로 보인다.
- 돌고 있는 보드에서 고친 Plan이 승인을 기다리는 경우도 같은 기준으로 보인다. `intent`가 `"continue"`인
  것("보드에서 이어서 실행")은 넣지 않는다.
- 함에서는 Plan을 승인하지 않는다. 줄은 "대화 열기"만 가진다. Plan은 읽고 승인하는 것이고, 대화의 워크플로
  막대가 Plan을 펼쳐 보인다. 메인 대화의 도구 승인과 같은 방식이다.
- 읽기: `GET /api/projects/:project/approvals`를 그대로 쓴다. 응답의 tagged union에 `Plan` case를 더했다. 새
  endpoint, query key, SSE topic은 없다. Plan 승인과 run의 끝은 이미 `run-state`를 보내고, `run-state`는 이
  읽기를 다시 하게 한다. 읽기는 상태를 고치지 않는다(`workflows.reconcile`을 부르지 않는다).
- union의 이름을 `WaitingToolApproval`에서 `WaitingApproval`로 바꿨다. Plan은 도구 승인이 아니다. 파일 이름,
  메서드 이름, endpoint 경로는 그대로다.
- 보관한 대화의 것은 보이지 않는다.
- Chat 모드로 돌린 대화의 것은 보이지 않는다 (2026-11-30). 그 대화의 워크플로 막대가 Chat 모드에서는
  보이지 않아 "대화 열기"로 가도 승인할 수 없기 때문이다. 모드 전환은 Goal과 Plan을 그대로 두므로 Goal
  모드로 돌아오면 같은 Plan이 다시 보인다.
- 남은 것: 메인 대화의 도구 승인과 Plan 승인을 함에서 답하기.

## 다른 프로젝트 후보 좁히기를 빼고, find_memory가 검색 범위를 받는다 (2026-11-30)

`docs/vector-index-design.md` 4단계를 뺐다. 근거는 그 문서의 "4단계를 뺀 이유"에 있다.

- 사용자 결정: 후보 좁히기와 일부만 읽고 돌려주기를 뺀다. 2026-11-25에 "다른 프로젝트를 다 읽지 않게, 적어도
  후보를 좁힌다"고 정했지만, 재 보니 다른 프로젝트 전부를 읽는 벡터 검색이 실제 DB에서 1.16ms, 벡터
  1,000,000개에서 13ms였다. 범위로 나눠 읽으면 오히려 느렸고(스레드 4개 4.3ms), 요약을 만들 원래 벡터도
  없다.
- `find_memory`는 다른 프로젝트까지 찾기가 켜져 있을 때 `scope`를 받는다. `"project"`(기본)는 지금
  프로젝트, `{ projects: [...] }`는 지금 프로젝트와 이름을 댄 프로젝트, `"all"`은 허용된 프로젝트 전부다. 설명에
  다른 프로젝트 이름을 최근 순으로 싣고, 없는 이름은 `unknown_project`로 돌려준다. 꺼져 있으면 `scope`가 없다.
- 기본이 지금 프로젝트라 다른 프로젝트를 전보다 덜 찾는다. 모델은 지금 프로젝트에 답이 없거나 사용자가 다른
  프로젝트를 가리킬 때 넓힌다. 턴의 기억 보충, read_evidence, trace_evidence는 범위를 받지 않고 지금처럼
  허용된 프로젝트 전부를 읽는다.
- 목록의 순서는 대화마다 처음 본 대로 둔다. 다른 대화가 돌 때마다 순서가 바뀌면 도구 설명이 바뀌어 그 대화의
  prompt cache가 깨진다. 프로젝트가 늘거나 줄거나 이름이 바뀔 때, 앱을 다시 시작할 때, 하루가 지날 때만 다시
  만든다.
- 지금 프로젝트와 다른 프로젝트의 읽기를 차례로 돌리던 것을 동시에 돌린다. 둘은 reader worker 둘에 나뉜다.

## worktree에 넣는 무시된 파일은 native-io로 clone한다 (2026-12-01)

- 카드 worktree와 Goal checkout마다 `.worktreeinclude` 파일을 통째로 복사해서, 96 MB인
  `memory-turbovec.node`가 worktree 하나마다 디스크를 그만큼 썼다. 추적 파일은 이 저장소에서 16.5 MiB라 더 작다.
- git-coworktree(APFS·btrfs·XFS에서 `git worktree add`를 clone으로)로 바꾸지 않는다. `.worktreeinclude`를 끌 수
  없어 credential 파일을 빼는 규칙을 우회하고, 외부 Go 바이너리가 실행 파일 배포에 없으며, 2026-11-27에 생긴
  프로젝트다. 이 저장소에서는 추적 파일이 작아 얻는 것도 적다.
- Node의 `COPYFILE_FICLONE`은 macOS에서 clone하지 않고(libuv 1.52.1, `COPYFILE_FICLONE_FORCE`는 `ENOSYS`),
  Effect `FileSystem.copy`에는 clone 옵션이 없다. 그래서 `packages/native-io`(napi, release 약 360 KB)가 Rust
  `std::fs::copy`로 `copyFile`을 준다. macOS `fclonefileat`, Linux `copy_file_range`(btrfs·XFS reflink), Windows
  `CopyFileExW`(ReFS·Dev Drive block clone)를 써서 OS 분기가 없다.
- turbovec에 넣지 않고 따로 둔다. turbovec은 Lindera 사전을 넣어 빌드하는 무거운 벡터 색인 모듈이다.
- addon을 불러오지 못하거나 복사가 실패하면 `fs.copy`로 통째로 복사한다. 실행 파일은 addon이 없으면 패키징을
  멈춘다.

## @ui-sdk를 도메인 5개 재구현의 기준으로 고정한다 (2026-12-01)

- apps/agent는 @ui-sdk/react·@ui-sdk/core를 설치 시점 최신 베타(0.1.0-beta.23)로 정확한 버전 pin한다. 캐럿·틸드 없이 apps/agent/package.json에 기록하고 catalog에는 넣지 않는다. 나머지 의존성은 기존 catalog 흐름을 그대로 유지한다.
- @ui-sdk/react는 react·react-dom·@types/react(>=19.2.10) peer를 요구한다. @types/react는 optional peer라 apps/agent의 @types/react catalog 버전으로 충분하다.
- @ui-sdk/react/package.json의 @ui-sdk/core peer는 ^0.1.0-beta.23이라 같은 버전으로 설치한다. 스킬과 설치된 문서(docs/llms.txt 등)는 설치 시점의 @ui-sdk/* 안에서 읽는다. vercel-labs/ui의 packages/core/skills/ui-sdk(SKILL.md + references 8종)는 .agents/skills/ui-sdk에 복사해 시작 지점으로 둔다. 설치된 @ui-sdk/core가 동봉한 agent skill은 승인 대기 상태로 두었다(리뷰 없이 승인하지 않는다).
- AGENTS.md(apps/agent)의 UI 지침은 shadcn 흐름을 기본으로 유지하되, 채팅 도메인 재구현 컴포넌트 5개(message, bubble, trace, code-block, message-scroller)만 ui-sdk 기반으로 다시 만든다는 지침을 추가한다. 전면 전환이 아니다. 나머지 UI(1:1 대응 22개, 부분 대응 6개, 레이아웃·장식 10개)는 shadcn을 그대로 둔다. 기존 저장소 규칙(no-arbitrary-values, 타입으로 확인되지 않는 테스트만)은 유지한다.
- 재구현 컴포넌트의 공개 API 변경은 이 결정과 별도로 날짜와 함께 기록한다.

## shadcn→ui-sdk 전환 2단계: 1:1 대응 22개를 @ui-sdk/react 배포 컴포넌트로 교체한다 (2026-12-01)

- apps/agent/app/components/ui의 1:1 대응 22개(button, input, textarea, switch, select, combobox, command, dialog, alert-dialog, dropdown-menu, tabs, tooltip, hover-card, popover, collapsible, toggle, field, label, separator, scroll-area, progress, sheet)를 @ui-sdk/react 배포 컴포넌트로 교체한다. dropdown-menu→Menu, sheet→Drawer처럼 이름만 다른 대응을 포함하고, command는 ui-sdk Command로 cmdk 의존을 대체한다.
- 그 22개 파일에서는 @shadcn/react와 @base-ui/react 의존을 완전히 없앤다. 공개 API는 가능한 한 유지하고, 유지 불가한 변경만 그때마다 날짜와 함께 기록하고 사용자에게 보고한다.
- 아직 전환하지 않는다: 부분 대응 6개(toggle-group, button-group, attachment, prompt-input, input-group, sidebar)와 레이아웃·장식 10개의 @base-ui 유틸(mergeProps·useRender) 정리, 에이전트 사용 가능화, 신규 컴포넌트 추가. 이들은 후속 단계다.
- data-slot 관례와 README Invariants의 컴포넌트 간 의존 방향, components 디렉터리의 '하위 디렉터리·barrel 없음' 관례, Tailwind 임의 값 금지, 타입으로 확인되지 않는 테스트만 추가하는 규칙은 유지한다. @ui-sdk/*는 설치된 0.1.0-beta.23 exact pin을 유지한다(버전 승격은 사용자 승인 필요).

## 채팅 도메인 5개 컴포넌트의 ui-sdk 경로 결정 (2026-12-01)

아래는 .agents/skills/ui-sdk/references/build-interface.md(선택표)와 create-component.md(behaviors 카탈로그·patterns), 그리고 설치된 0.1.0-beta.23 문서(node_modules/@ui-sdk/react/docs/components/*.md, llms.txt)를 각 구현과 대조해 정한 경로다. 지금은 경로 결정만 기록하고, 구현 과정에서 바뀌는 공개 API는 별개의 날짜와 함께 기록한다.

### message (apps/agent/app/components/ui/message.tsx, 2026-12-01)

- 경로: (b) 자작 유지 + ui-sdk 관례 이식. @ui-sdk/core 프리미티브는 만들지 않는다.
- 근거: 선택표(build-interface.md)의 어느 행도 message를 다루지 않는다. create-component.md의 behaviors 카탈로그(createRovingFocus, createListbox, createGridFocus, createCellRange, createSelection, createTypeahead, createInputHistory, createFocusRecovery, bindPanel, announce, createReorder, bindScrollPicker, bindDrag, createPopup + popupState·popupTrigger·popupContent, elements, selects, isRTL, idPart, text-match, date, createTreeCollection)는 전부 상태·키보드·포커스 동작을 다루고, message.tsx는 data-slot을 달린 div 파트(MessageGroup, Message, MessageAvatar, MessageContent, MessageHeader, MessageFooter)뿐이라 조립할 동작이 없다. patterns.md도 레이아웃 패턴을 다루지 않는다.
- 유지 동작: data-slot 관례(message-group, message, message-avatar, message-content, message-header, message-footer), `align="end"` 시 `data-align="end"` + flex-row-reverse + `group-data-[align=end]/message:*:data-slot:self-end`, ghost variant의 px-0(`group-has-data-[variant=ghost]/message:px-0`), MessageContent의 wrap-break-word, `data-align` 속성 전파.
- API 변경 예상: 없음. 파트 경로와 props는 그대로다. 이식은 ui-sdk 관례(build-interface.md §5 "Every part has data-slot")를 data-slot 이름으로 그대로 지키는 것이다.
- 참고: 선택표에는 "A user's image with a fallback | Avatar" 행(llms.txt의 아바타 엔트리, components/avatar.md "Show an image with a fallback while it loads or if it fails")이 있지만, message.tsx는 현재 이미지를 자체적으로 넣지 않고 MessageAvatar는 앱 코드에서 호출되지도 않는다(2026-12-01 기준 조사). 이미지를 도입할 때 Avatar 검토는 별도 결정으로 남긴다.

### bubble (apps/agent/app/components/ui/bubble.tsx, 2026-12-01)

- 경로: (b) 자작 유지 + ui-sdk 관례 이식.
- 근거: 선택표에 bubble 행이 없다. 설치된 llms.txt 카탈로그에도 bubble·feed 계열 엔트리가 없다. create-component behaviors도 해당이 없다. bubble.tsx는 7 variant cva + align + BubbleContent(useRender) + BubbleReactions 레이아웃이다.
- 유지 동작: variant 7개(default/secondary/muted/tinted/outline/ghost/destructive), 색은 안쪽 BubbleContent에 입히는 구조(루트는 `*:data-[slot=bubble-content]:bg-*`, `[&>[data-slot=bubble-content]:is(button,a):hover]:bg-*`), data-slot(bubble-group, bubble, bubble-content, bubble-reactions)과 data-variant·data-align·data-side, BubbleContent의 `render`를 통한 태그 교체, BubbleReactions의 절대 배지 배치(top/bottom + start/end, ring-2 ring-card).
- API 변경 예상: 없음. BubbleContent의 현재 `useRender`(@base-ui/react/use-render)는 ui-sdk 관례의 `render` prop(build-interface.md §2 "Use render to change a part's element") 형태로 이식할 수 있으나, 현재 앱 코드는 render를 넘기지 않는다.
- 구현 기록(2026-12-01): 구현 중 하나의 공개 API 변화가 실측됐고 기록한다 — BubbleContent는 `@ui-sdk/react/primitive`의 `renderElement`로 이식됐으며, 이 구조에서는 `render` 함수가 Base UI `useRender`가 넘긴 `{ slot: "bubble-content" }` 대신 `{}`(빈 state, renderElement에 state를 넘기지 않으므로 기본값)를 받는다. 실측(bubble.test.tsx의 `render` 교체 테스트가 통과하는 것)으로 확인했으며, 현재 앱 코드는 render를 함수형으로 넘기지 않아 관측 가능한 공개 API는 유지된다(태그 교체·data-slot·className merge는 유지). `className`의 함수형 형태도 같은 state에서 동작한다.
- 참고: BubbleReactions는 절대 배지 레이아웃이라 ui-sdk 카탈로그에도 대응 행이 없다(Avatar 행은 이미지 폴백이고 반응 배지는 성격이 다르다).

### trace (apps/agent/app/components/ui/trace.tsx, 2026-12-01)

- 경로: (b) 자작 유지 + ui-sdk 관례 이식. 접기 동작은 1:1 대응 22개인 Collapsible(~/components/ui/collapsible)을 그대로 쓴다.
- 근거: 선택표의 "Show a trace or request timings on a time axis | Waterfall" 행은 부적합하다. components/waterfall.md(설치된 0.1.0-beta.23)는 start/duration 스팬을 공유 time axis 위에 배치하는 treegrid로("Show a trace or a page's requests as bars on a shared time axis, with spans that expand" — 네트워크/테스트/빌드 스팬용), Trace는 단일 상태 행(running/error/pending) + 접기/펼치기 패널이고 타임축·스팬이 없다. 또 다른 대안인 Timeline(components/timeline.md "Show dated events in order, like an activity feed, a changelog or an order's progress, with arrow keys between them" — 날짜 순 이벤트·화살표 키 이동)도 부적합하다. patterns.md에 trace 패턴이 없다. 접기 로직은 1:1 대응 22개(apps/agent/AGENTS.md의 전제)이므로 이 Goal에서 교체하지 않는다 — 교체는 추후 Goal.
- 유지 동작: TraceLine status(running:제목 shimmer, error:text-destructive + hover 유지, pending:opacity-60; `data-status`), TraceIcon의 aria-hidden + SVG 크기, TraceTitle의 min-w-0 truncate + motion-reduce:shimmer-none, TraceDescription의 tabular-nums, TraceCollapsible 접힘 애니메이션(`h-(--collapsible-panel-height)`, data-ending-style:h-0, data-starting-style:h-0), TraceCollapsibleTrigger의 회전 chevron(`group-aria-expanded/trace-collapsible-trigger:rotate-90`)과 aria-expanded 기반 스타일, Trace의 `has-[>[data-slot=trace-line]]` 셀렉터 스타일.
- API 변경 예상: 없음. Trace, TraceLine(status), TraceIcon, TraceTitle, TraceDescription, TraceCollapsible(open/onOpenChange), TraceCollapsibleTrigger, TraceCollapsibleContent는 모두 유지한다.

### code-block (apps/agent/app/components/ui/code-block.tsx, 2026-12-01)

- 경로: (b) 프레임·관례 이식 수준(자작 유지). streamdown 하이라이팅 의존을 유지한다.
- 근거: 설치된 llms.txt·엔트리 목록과 선택표에 code-block/code-log 행이 없다. 복사 버튼의 copied 상태는 앱 수준 상태(2초 후 복원, Effect runFork/interrupt)로, 이는 ui-sdk 동작이 아니라 그대로 둔다. 복사 버튼의 Button은 1:1 대응 22개라 유지한다. patterns.md에도 해당 패턴이 없다.
- 유지 동작: CodeBlock/Header/Title/Actions/CopyButton/Content/Line/Footer 프레임과 data-slot, CodeBlockContent의 wrap/lineNumbers/startLine과 `--code-block-line-start` 줄 번호 카운터, `data-wrap`/`data-numbered`, dir="ltr", CodeBlockLine variant(default/added/removed/highlighted)과 empty line의 개행 유지, CodeBlockCopyButton의 copied 2초 복원과 sr-only aria-live 영역, CodeBlockActions의 절대 배치 + hover/focus-within 표시.
- API 변경 예상: 없음. 파트 props(value, wrap, lineNumbers, startLine, variant, size)는 유지한다.
- 하이라이팅 유지 확인: entry/chat/message.tsx가 codeHighlighter(entry/chat/markdown.tsx의 Streamdown @streamdown/code createCodePlugin)로 칠한 토큰을 CodeBlockLine children으로 넣는 구조는 유지한다. code-block.tsx 내부는 토큰을 인지를 않으므로 streamdown 의존은 앱 코드(markdown.tsx)에 있고 유지된다. code-block은 프레임·관례 이식 수준이 될 수 있다는 확인이 이 결정이다.

### message-scroller (apps/agent/app/components/ui/message-scroller.tsx, 2026-12-01)

- 경로: (b) 자작 스크롤 로직 유지 + ui-sdk 관례 이식. @ui-sdk/react/scroll-area는 부분 대체 후보로 기록하되 현재 결정은 자작 유지다.
- 근거: 선택표의 "Styled scrolling | Scroll Area" 행과 components/scroll-area.md(설치된 0.1.0-beta.23)는 ScrollArea의 `stickToEnd`가 "For a chat or a log, set stickToEnd to start at the bottom and keep new content in view until the user scrolls up; ScrollAreaScrollToEnd is a button that brings it back"(data-sticking·ScrollAreaScrollToEnd data-visible, controller `scrollToEnd`/`scrollToStart`/`isSticking`/`isAtEnd`/`isAtStart`)로 follow-to-end와 end 버튼은 커버한다. 하지만 현재 MessageScroller의 고유 동작 대부분은 ScrollArea가 다루지 않는다: (i) MessageScrollerContent의 직계 항목이 위에 삽입될 때 보이던 항목의 자리를 지키는 scroll anchoring(MessageScrollerItem scrollAnchor, "첫 항목이 뒤로 밀리면 위에 끼운 것으로 보고 보이던 항목의 자리를 지킨다"), (ii) Provider autoScroll + scrollEdgeThreshold 120px(chat-history.tsx의 followDistance), (iii) direction start/end 양쪽 버튼(MessageScrollerButton direction), (iv) useMessageScroller·useMessageScrollerScrollable·useMessageScrollerVisibility 훅, (v) data-pending-scroll:invisible·scroll-fade·scrollbar-gutter-stable 스타일 관례. 따라서 ScrollArea를 대체로 쓰는 대신 자작 스크롤 로직을 유지하고 ui-sdk 관례(data-slot, render 함수, 상태 속성)를 이식하는 것이 안전하며, 대응 프리미티브가 전부는 아니라는 판단이 근거다.
- 유지 동작: Provider autoScroll(맨 아래 scrollEdgeThreshold 안일 때 새 내용 따라가기), scroll anchoring(직계 항목 하나하나 항목이고, 첫 항목이 뒤로 밀리면 보이던 항목의 자리를 유지), MessageScrollerItem의 shrink-0 + contain-intrinsic-size + content-visibility:auto, MessageScrollerButton의 start/end 방향(data-direction, data-active 애니메이션, sr-only 라벨), useMessageScroller·useMessageScrollerScrollable·useMessageScrollerVisibility 훅 export.
- API 변경 예상: 훅 시그니처와 MessageScrollerButton의 render/variant/size prop은 이식 과정에서 바뀔 수 있다(구현 시점에 기록). 나머지는 유지한다.
- 구현 시점 기록 (2026-12-01): 훅 시그니처와 MessageScrollerButton의 render/variant/size/behavior prop은 이식 과정에서 바뀌지 않았다. 공개 API는 그대로 유지한다 — MessageScrollerProvider(autoScroll, defaultScrollPosition, scrollEdgeThreshold, scrollMargin, scrollPreviousItemPeek), MessageScroller·MessageScrollerViewport(preserveScrollOnPrepend)·MessageScrollerContent(spacerClassName)·MessageScrollerItem·MessageScrollerButton(behavior) 컴포넌트와 훅 3종 시그니처(useMessageScroller: scrollToEnd/scrollToMessage/scrollToStart, useMessageScrollerScrollable: start/end, useMessageScrollerVisibility: currentAnchorId/visibleMessageIds). 실제 API가 생겼다고 기록하지 않았으므로 호출부는 갱신하지 않았다(chat-history.tsx의 사용은 모두 그대로 작동).

## BubbleContent className 좁힘 (2026-12-01)

- BubbleContent는 2026-12-01자 renderElement 이식 때 `className`을 `string | ((state) => string | undefined)` union으로 받았으나, 저장소 lint(effecttsgo/anti-slop)와 renderElement의 merge 방식이 함수형 className을 문자열로 문자열화해 깨뜨리는 것을 실측으로 확인했다. 부모가 합성한 베이스 클래스에 사용자 className을 얹으므로 함수형 합성은 불가능하다. 그래서 경계에서 입력을 좁혀 `className?: string`만 받는 것으로 결정했다.
- 실측 영향: bubble.test.tsx의 파일 내부 호출은 className을 문자열로만 넘기고(BubbleContent render 교체 테스트는 `render={<p />}`만 넘긴다), 앱 코드(images.tsx·message.tsx)도 BubbleContent에 className을 넘기지 않는다. 좁힘은 관측 가능한 공개 API가 바뀌지 않는 수준이다(현재 앱 코드는 어느 경우에도 함수형 className을 넘기지 않는다).
- 참고: 같은 days의 결정 기록(bubble 구현 기록)의 "className의 함수형 형태도 같은 state에서 동작한다"는 이 결정으로 대체된다. render는 여전히 `{}`(빈 state)를 받는다.

## MessageScrollerButton renderElement 이식 (2026-12-02)

- 병합 게이트 반려(2026-12-02 검증 반려)에 따라 MessageScrollerButton(apps/agent/app/components/ui/message-scroller.tsx)의 `@base-ui/react/use-render`(2행 import, MessageScrollerButtonProps 타입, useRender 호출)을 `@ui-sdk/react/primitive`의 `renderElement(tag, props, render?, state?)`로 이식했다. base-ui의 `stateAttributesMapping`으로 자동 내려가던 상태 속성은 props에 직접 계산해 넣는다 — `data-active`(active 값), `data-direction`, `data-slot="message-scroller-button"`, `data-variant`, `data-size`(direction/variant/size/slot). render element는 계속 `<Button variant size />`이고, 함수형 render와 part 속성(type, inert, tabIndex, onClick, children, className) 경계는 그대로다. className은 BubbleContent 2026-12-01 결정과 같은 이유로 `className?: string`으로 좁혔다(함수형 합성은 renderElement의 merge 방식으로 문자열화해 깨진다).
- 관측된 state 전달 차이: 없다. base-ui는 함수형 render에 `(props, state)`를 넘기고 props에 state 속성(`data-active`·`data-direction` 등)를 merge한 채로 넘겼고, 이식판은 props가 같은 state 속성(`data-active`·`data-direction`·`data-slot`·`data-variant`·`data-size`)을 포함하고 state를 4번째 인자로 같은 값(`{ active, direction, slot, variant, size }`)으로 넘긴다. data-active 매핑은 custom mapping → props 직접 계산으로 바뀌었지만 결과 HTML은 동일하다.
- 관측된 공개 차이: PartProps<"button">는 children을 state 함수형으로 받을 수 있고 renderElement가 그를 state로 해석한다. base-ui 이식판은 함수형 children을 props에 그대로 넘겨 React가 에러를 냈다. 현재 앱 코드(chat-history.tsx의 사용)는 children을 평문으로 넘기므로 관측 가능한 공개 API는 유지된다.
- 불변: MessageScrollerButton의 공개 props(direction, variant, size, behavior, render, className, children 외 DOM button props)와 호출부(chat-history.tsx, render 없이 children만 전달)는 수정 없이 동작한다.

## MessageScroller Scroll Area 기반 재구현 (2026-12-02)

- 결정: s8 검증 반려(2026-12-02)에 따라 message-scroller의 스크롤 컨테이너를 @ui-sdk/react/scroll-area의 ScrollArea/ScrollAreaViewport로 재구현한다. stick-to-bottom(맨 아래 따라가기)은 `stickToEnd={autoScroll}`와 공유 컨트롤러의 `scrollToEnd`(instant/smooth)에 위임한다. MessageScrollerViewport의 `data-slot="message-scroller-viewport"`는 커스텀 render element(`render={<div data-slot="message-scroller-viewport" />}`)로 유지한다. 나머지 자작 로직은 유지한다: prepend scroll anchoring( captureRestoreTarget / restorePrependPosition / pendingScrollToMessage / pendingDefaultScrollStore — ScrollArea가 다루는 것이 아니다), MessageScrollerContent·MessageScrollerItem(shrink-0, contain-intrinsic-size, content-visibility:auto) 자작 인라인 로직, data-scrollable·data-autoscrolling·data-pending-scroll·scroll-fade·scrollbar-gutter-stable 스타일 관례, data-slot 관례(message-scroller/viewport/content/item/button).
- scrollEdgeThreshold(120px, chat-history.tsx의 followDistance)와 stickToEnd의 차이: ScrollArea의 stickToEnd는 "끝에서 시작해 새 내용을 계속 따라가고, 위로 스크롤하면 놓고, 아래로 돌아오면 다시 붙는" 동작이며 임계값을 받지 않는다. 120px 의미를 유지하는 곳은 stateStore의 `data-scrollable`(start/end 게이트)로, 여전히 scrollEdgeThreshold 안이면 끝쪽으로 따라가는 상태 속성으로 유지한다. stick-to-bottom의 실질적인 따라가기(뒤로 밀림·새 내용 따라가기)는 ScrollArea가 담당하고, data-scrollable은 120px 게이트로 그대로다. 이 차이는 2026-12-01 기록의 "Provider autoScroll(맨 아래 scrollEdgeThreshold 안일 때 새 내용 따라가기)" 유지 동작이 2026-12-02 결정과 달라진다는 뜻이다 — follow-to-end의 관측 기준은 이제 stickToEnd와 컨트롤러이며, scrollEdgeThreshold는 state 속성 게이트로만 남는다.
- 공개 API 변경: 없다. MessageScrollerProvider·MessageScroller·MessageScrollerViewport·MessageScrollerContent·MessageScrollerItem·MessageScrollerButton과 훅 3종(useMessageScroller: scrollToEnd/scrollToMessage/scrollToStart, useMessageScrollerScrollable: start/end, useMessageScrollerVisibility: currentAnchorId/visibleMessageIds)의 시그니처는 그대로다. 내부만 바뀌었다 — jsdom 테스트 하네스는 ScrollArea 바인딩이 viewport 바인딩에서 ResizeObserver를 요구하는데 jsdom에 없어서(자작 코드는 typeof 가드로 건너뛰던 지점) 대상 컴포넌트가 바로 필요한 전제 조건이 됐다. test harness에 한 번만 없는 동안 ResizeObserver 스텁(observe/unobserve/disconnect를 갖춘 never-firing 구현)을 설치하고, 테스트 케이스·인코딩된 동작(autoScroll→끝 따라가기, prepend→보이던 항목 자리 유지)은 변경하지 않았다.
- 관찰 차이: ScrollArea/Controller에는 data-scrollable이 없다(그것은 앱이 직접 계산하는 start/end 게이트로 유지한다). controller의 isAtEnd/isSticking 등은 ui-sdk 내부 상태이며 MessageScrollerButton의 data-active/direction/slot/variant/size 렌더 경계는 변경하지 않았다.
- 테스트 상태: jsdom 하네스의 autoScroll following-bottom(내용 커질 때 아래 끝으로)·prepend 자리 유지 두 케이스가 그대로 통과한다(vp test app/components/ui: 5파일 17/17).

## MessageScrollerButton ui-sdk Button 교체 (2026-12-02)

- 결정: MessageScrollerButton(apps/agent/app/components/ui/message-scroller.tsx)의 렌더 요소를 shadcn 스타일 button(`~/components/ui/button`, Base UI 래퍼)에서 @ui-sdk/react의 Button(`@ui-sdk/react/button`, 0.1.0-beta.23)으로 교체한다. shadcn·Base UI 전면 제거 Goal의 1단계로, message-scroller 파일 내 shadcn Button import를 끊는다. 공개 API(render prop 포함)와 props 경계(type, inert, tabIndex, onClick, children, className, variant, size, direction, behavior)는 유지한다.
- 유지 동작: data-active(active 값)·data-direction·data-variant(기본 secondary)·data-size(기본 icon-sm)·data-slot("message-scroller-button")·inert(비활성 시)·tabIndex(비활성 시 -1)·type("button")·sr-only 라벨과 `[&_svg]` 크기 관례는 그대로다. 버튼의 shadcn 외관(base + secondary 호버 + size-6 아이콘, app.css 토큰, 임의값 없이 README 치환 표 수준의 클래스)은 파일 내 로컬 cva(`messageScrollerButtonVariants`, shadcn buttonVariants의 동일 클래스 표)로 재현하고, 기준 클래스 follow-up은 파일의 기존 클래스 병합과 동일한 cn/cva 경로로 처리한다. 공개 API의 variant/size 타입 값은 shadcn의 variant/size union과 동일하게 유지한다.
- 관측된 차이: ui-sdk Button은 프리미티브 attr로 `data-slot="button"`을 주입하고(elementPropsFromAttrs의 slot attr 우선 규칙), 사용자 props로 준 data-slot은 덮인다. 그래서 렌더 요소 render prop(`<button data-slot="message-scroller-button" />`)을 UiButton에 넘겨 최종 출력을 다시 선언한다. 그 외 data-active/data-direction/data-variant/data-size/inert/tabIndex/className/children은 user props 경로로 그대로 들어간다. jsdom 실측: `<button data-slot="message-scroller-button" ... data-active="true" data-direction="end" data-variant="secondary" data-size="icon-sm" type="button">` + 아이콘 svg + `.sr-only` 라벨 — shadcn 교체 전과 동일한 결과다.
- 알려진 jsdom 한계: ui-sdk Button의 bind는 `document` 상의 fieldset을 감시하며 `HTMLFieldSetElement`를 참조한다. jsdom 하네스는 해당 글로벌을 설치하지 않아 MessageScrollerButton을 jsdom에서 마운트하면 즉시 ReferenceError가 난다(브라우저에는 global이 존재해 제품 경로는 정상). 현재 하네스(17/17 suite)는 버튼을 마운트하지 않아 통과한다. 향후 버튼을 마운트하는 테스트를 추가할 때는 하네스 설치 글로벌에 HTMLFieldSetElement를 추가해야 한다.
- 공개 API 변경: 없다. MessageScrollerButton의 공개 props와 호출부(chat-history.tsx)는 수정 없이 동작한다.

## dropdown-menu → ui-sdk Menu, select → ui-sdk Select 교체 (2026-12-04)

- 결정: apps/agent/app/components/ui/dropdown-menu.tsx와 select.tsx를 @ui-sdk/react(0.1.0-beta.23) 배포 컴포넌트로 교체한다. dropdown-menu는 `@ui-sdk/react/menu`(이름만 다른 1:1 대응), select는 `@ui-sdk/react/select`다. 두 파일의 @shadcn/react·@base-ui/react import는 0건이 됐다.
- 공개 API 변경: 없다. DropdownMenu 14개 파트(Menu/Trigger/Content/Group/Label/Item/CheckboxItem/RadioGroup/RadioItem/Separator/Shortcut/Sub/SubTrigger/SubContent)와 Select 8개 파트(Select/Content/Group/Item/Label/Separator/Trigger/Value)의 이름·시그니처는 그대로다. 호출부(project-menu.tsx, account-switcher.tsx, theme.tsx, model-picker.tsx, permission-mode-select.tsx, settings-dialog.tsx)는 수정하지 않았다.
  - 정정(2026-12-08, 통합 카드): 위 "공개 API 변경: 없다"는 틀렸다. 교체 전(4d027442^) dropdown-menu.tsx는 DropdownMenuPortal을 포함해 15개를 export했고, select.tsx는 SelectScrollUpButton/SelectScrollDownButton을 포함해 10개를 export했다. 이 교체로 DropdownMenuPortal과 SelectScrollUpButton/SelectScrollDownButton(ui-sdk Select에 대응 없음)이 없어져 각각 14개·8개가 됐다 — 공개 API가 바뀐 것이다. 상세·날짜는 아래 취합 요약을 따른다.
- 내부 적응(공개 시그니처는 유지): (1) ui-sdk Menu의 Trigger/CheckboxItem/SubTrigger/RadioItem은 children을 state 함수형으로 받는 타입이라 래퍼에서 `children?: React.ReactNode`로 좁혔다(평문 children만 쓰는 앱 코드와 동일 동작). (2) ui-sdk MenuCheckboxItem은 `value`가 필수라, shadcn API는 value 없이 checked만 쓰므로 래퍼가 value를 선택적으로 만들고 없으면 `React.useId()` fallback을 넘긴다(`checkboxValue`는 `props.checked ?? values[value]` 순이라 제어 사용은 checked가 우선해 fallback이 동작에 영향을 주지 않는다). (3) Checkbox/RadioItem·SelectItem의 체크 표시는 shadcn DropdownMenuItemIndicator/SelectItemText+Indicator 조합을 ui-sdk `MenuItemIndicator`·`SelectItemText`+`SelectItemIndicator`로 옮겼고 slot·클래스 관례는 유지했다. (4) Select의 onValueChange는 ui-sdk가 `string | null`을 준다 — 타입 시그니처는 그대로 노출하고, 테스트에서만 좁혀 받는다.
- 유지 동작: 메뉴 열기·아이템 선택(onSelect), 체크박스 토글(aria-checked, data-checked), 라디오 그룹, 서브메뉴, destructive variant, inset, data-slot 관례(dropdown-menu-* / select-*), README 치환 표 수준의 클래스(임의값 없음 — `max-h-(--available-height)`·`w-(--anchor-width)`·`origin-(--transform-origin)`은 ui-sdk가 제공하는 CSS 변수 참조다).
- 테스트: app/components/ui/dropdown-menu.test.tsx (jsdom, 3케이스 — 메뉴 열기+아이템 선택 onSelect, Select 아이템 선택 시 onValueChange, MenuCheckboxItem 토글) 통과. settings-dialog.test.tsx의 jsdom 하네스는 ui-sdk Select의 form 바인딩이 `HTMLFieldSetElement` 글로벌을 요구해 설치 글로벌에 추가했다(브라우저에는 존재, 하네스만의 보강).
  - 정정(2026-12-08, 카드 s13): 위 \"3케이스 통과\"는 틀렸다. 세 테스트 모두 `@effect/vitest`의 맨 `it(name, () => Effect.gen(...))`로 작성돼 있어 Effect가 실행되지 않았다(반환값이 Promise가 아니라서 vitest가 기다리지 않고 0~2ms에 항상 통과로 보인다 — 2026-12-08 combobox 기록이 이 문제를 처음 짚었다). 실제로는 세 테스트 중 어느 것도 dropdown-menu-_/select-_ 요소를 단언한 적이 없었다. `it.live`로 고쳐 실행해보니 두 가지 실제 래퍼 결함이 드러났다: (1) `@ui-sdk/react`의 Menu/Select 파트는 `data-slot`을 primitive 이름(`menu-*`)에서 항상 자체 계산해 사용자 props의 값을 덮어쓴다(use-primitive.js의 `attrs()`가 slot attrs를 user props보다 나중에 펼친다) — Select는 래퍼 접두사가 우연히 `select-*`라 증상이 없었지만, DropdownMenu는 Menu 기반이라 `data-slot=\"dropdown-menu-*\"` prop이 전부 무효였다(실제로는 `menu-*`가 렌더됐다). dropdown-menu.tsx·select.tsx의 각 파트 컴포넌트에 `forceSlot` ref(마운트 후 `setAttribute(\"data-slot\", …)`로 올바른 이름을 강제)를 추가해 고쳤다 — 공개 API(props 시그니처)는 바뀌지 않았다. (2) jsdom 하네스에 `AbortController`/`AbortSignal`/`EventTarget`/`MutationObserver`/`ResizeObserver`/`Element.prototype.getAnimations`/`scrollIntoView`/`CSS.escape` 글로벌이 없어 실제로 마운트하면 즉시 예외가 났다 — overlays.test.tsx의 기존 관례를 따라 테스트 하네스에 추가했다. 세 테스트는 이제 `it.live`로 실행되고(각 250~600ms, 본문의 120ms sleep 2회보다 길다), 실제 dropdown-menu-_/select-_ DOM 요소에 단언한다. 이 data-slot 결함은 테스트에만 그치지 않았다 — `item.tsx`의 `in-data-[slot=dropdown-menu-content]:p-0`(Item 컴포넌트가 dropdown-menu 안에 놓였을 때 패딩을 없애는 규칙)이 실제로는 `menu-content`가 렌더돼 조용히 죽어 있었다. `forceSlot` 수정으로 이 선택자도 다시 동작한다.

## ratchet 규칙은 코드 규칙은 저장소에, 명령 금지는 개인 설정에 둔다 (2026-12-04)

- 결정: ratchet(에이전트의 명령과 커밋을 규칙으로 막는 CLI)을 들인다. 새로 더한 코드 줄을 검사하는 규칙(`let`, `while`, `throw`, lint 끄기 주석 같은 것)은 `AGENTS.md`의 rule 블록으로 커밋한다. 셸 명령을 막는 규칙(`git stash` 같은 것)은 커밋하지 않는 개인 설정 `.ratchet/checks.yaml`에 둔다.
- 이유: `.ratchet/`는 전역 gitignore로 빠지므로 실행자가 일하는 별도 worktree에 따라가지 않는다. 코드 규칙은 실행자도 지켜야 하므로 저장소에 있어야 한다. 명령 금지 가운데 `vp install`처럼 main checkout에서만 막아야 하는 것이 있어 개인 설정이 맞다.
- 사용자: "둘 다".
- 들인 것: 코드 규칙 여덟 개(`no-let`, `no-while`, `no-throw`, `no-switch`, `no-key-in-check`, `no-unknown-type`, `no-lint-suppressions`, `no-nanoid`)를 `AGENTS.md`의 `## 코드 규칙 (ratchet)`에 두었다. `.vite-hooks/pre-commit`이 `vp staged` 다음에 `ratchet check --staged`를 돌린다. ratchet이 없는 기계에서는 건너뛴다. 이미 있던 줄은 검사하지 않는다. `no-unknown-type`만 경고다(계획 052).

## 오버레이·전이 5개 컴포넌트를 @ui-sdk/react 배포 컴포넌트로 교체 (2026-12-05)

- 결정: popover·tooltip·hover-card·collapsible·tabs(apps/agent/app/components/ui)를 @ui-sdk/react 0.1.0-beta.23 배포 컴포넌트(popover, tooltip, hover-card, collapsible, tabs)로 교체했다. 다섯 파일에 @shadcn/react·@base-ui/react import는 더 이상 없다.
- export 시그니처 유지: Popover/PopoverTrigger/PopoverContent/PopoverHeader/PopoverTitle/PopoverDescription, Tooltip/TooltipTrigger/TooltipContent/TooltipProvider, HoverCard/HoverCardTrigger/HoverCardContent, Collapsible/CollapsibleTrigger/CollapsibleContent, Tabs/TabsList/TabsTrigger/TabsContent/tabsListVariants는 모두 그대로다. sidebar(Tooltip 3파트)와 trace(Collapsible 3파트)의 소비는 수정 없이 동작한다.
- 공개 API 변경 1 — TooltipProvider는 아무 것도 하지 않는 통과 컴포넌트가 됐다. ui-sdk는 provider 없이 툴팁을 묶는다("Tooltips group without a provider"). provider가 가지던 `delay`는 Tooltip 루트 prop이며, 이전 Provider의 기본값(`delay = 0`)을 유지하기 위해 래퍼 Tooltip이 `delay = 0`을 기본으로 넘긴다(ui-sdk 자체 기본은 600ms지만 이전 동작은 즉시 열림이었다). TooltipProvider에 delay 따위를 넘기던 호출부는 없다(root.tsx만 children으로 감쌌다).
- 공개 API 변경 2 — HoverCardTrigger의 `delay`·`closeDelay` prop이 사라졌다. ui-sdk는 delay를 HoverCard 루트가 받는다(trigger는 받지 않는다). 이를 쓰던 호출부는 context-meter.tsx 하나로, `delay={150}`을 HoverCardTrigger에서 HoverCard로 옮겼다.
- 상태 속성 이식(tabs): ui-sdk TabsTab은 `data-selected`를 쓰고(Base UI는 `data-active`), `data-horizontal`/`data-vertical` 편의 속성이 없어 `data-orientation`만 내려준다. 그래서 파일 안의 클래스를 `data-active:`→`data-selected:`, `group-data-horizontal/tabs:`→`group-data-[orientation=horizontal]/tabs:`(및 vertical)로 고쳤다. 이는 컴포넌트 간 계약이 아니라 tabs.tsx 안의 클래스 문자열이다.
- data-slot 유지: ui-sdk 배포 파트의 슬롯 이름 중 세 개가 기존 값과 다르다(collapsible-panel/tabs-tab/tabs-panel 대 collapsible-content/tabs-trigger/tabs-content). 래퍼가 `render={<div data-slot="collapsible-content" />}`처럼 render 요소로 기존 슬롯 이름을 유지한다(render 요소의 props가 파트 속성보다 이기는 것을 jsdom 실측으로 확인). popover·tooltip·hover-card의 슬롯 이름은 ui-sdk와 같다. 어느 컴포넌트도 이 슬롯 이름을 CSS 선택자로 참조하지 않는다(2026-12-05 전수 검색).
- 콜랩스블 애니메이션 계약: ui-sdk Panel도 `--collapsible-panel-height`와 `data-starting-style`/`data-ending-style`을 주므로 trace의 높이 애니메이션 클래스는 그대로 동작한다.
- 툴팁 내용의 닫힘 렌더링: ui-sdk TooltipContent는 닫혀도 DOM에 남고 `hidden` 속성으로 숨겨진다(Base UI는 Portal). 사용자가 넘기는 `hidden` prop은 파트 상태와 합쳐진다(닫힘이면 무조건 hidden, 열렸을 때 사용자 hidden이 있으면 hidden) — jsdom 실측. sidebar의 `hidden={state !== "collapsed" || isMobile}` 소비는 그대로 동작한다.
- children 타입 좁히기: ui-sdk 파트의 children은 `ReactNode | ((state) => ReactNode)` 유니언이라, 이 유니언을 그대로 받은 래퍼를 JSX 자식 슬롯에 다시 넣는 소비자(trace의 TraceCollapsibleTrigger, TooltipContent의 화살표 형제)에서 타입 오류가 난다. 앱의 호출부는 전부 낱낱의 노드를 넘기므로 collapsible·tooltip 래퍼의 children을 `ReactNode`로 좁혔다(2026-12-01 BubbleContent className 좁히기와 같은 성격). 이 좁힘은 trace.tsx 소비를 그대로 통과시킨다.

## FieldLabel이 호출자 htmlFor를 가지면 ui-sdk 자동 배선을 건너뛴다 (2026-12-05)

- 결정: field.tsx의 FieldLabel은 호출자가 htmlFor를 주면 ui-sdk의 label 파트를 쓰지 않고 자작 Label 렌더로 폴백한다(id·htmlFor·className·data-slot은 그대로 유지). htmlFor가 없으면 기존처럼 ui-sdk FieldLabelPrimitive를 쓰되 render callback에서 호출자 id·htmlFor를 우선 적용한다.
- 이유: ui-sdk field의 label 파트는 모든 label에 공용 `${fieldId}-label` id를 주고, root의 bindFoundControl이 잡은 제어 요소에 그 id를 aria-labelledby로 주입한다. Field 안에 두 컨트롤을 가진 폼(compatible-accounts.tsx의 API 키 Input + 삭제 토글 Switch, 추론 단계 Input + 시작 단계 Select)은 두 label이 같은 id를 공유하고 각 제어가 다른 label을 가리키는 회귀가 난다(jsdom 실측: 두 label이 id ui-sdk-_r_0_-label 공유, aria-labelledby 주입). 호출자 htmlFor는 이미 그 제어를 가리키므로, ui-sdk 배선을 건너뛰면 두 label이 고유 id를 갖고 각 제어는 그대로 동작한다(jsdom 재실측: duplicate id 없음, 두 label이 각각 for=k/for=rm, switch span aria-labelledby가 자체 라벨을 가리킴).
- 공개 API 변경: 없다. FieldLabel의 시그니처(htmlFor, id, className, children 외 DOM label props)와 data-slot("field-label")는 그대로다. 다만 htmlFor를 주는 경우의 내부 배선이 ui-sdk 자동 배선에서 자작 라벨로 바뀐 것은 동작 차이이므로 기록한다.

## dialog → ui-sdk Dialog 교체 (2026-12-05)

- 결정: apps/agent/app/components/ui/dialog.tsx를 @ui-sdk/react 0.1.0-beta.23 배포 컴포넌트(dialog)로 교체한다. @shadcn/react·@base-ui/react import는 0건이 됐다.
- export 시그니처 유지: Dialog/DialogTrigger/DialogPortal/DialogClose/DialogOverlay/DialogContent/DialogHeader/DialogFooter/DialogTitle/DialogDescription 모두 그대로다. 소비자(command.tsx, board-panel.tsx, board-surface.tsx, images.tsx, cross-provider-approval.tsx, sidebar.tsx, open-improvements.tsx, mcp-login.tsx, settings-dialog.tsx)는 수정하지 않았다.
- 공개 API 변경 1 — DialogPortal은 더 이상 포털을 만들지 않는 API-호환 통과 컴포넌트가 됐다. @ui-sdk/react는 백드롭과 content를 자체 포털(Top Layer)에 렌더하므로 Portal 래퍼가 필요 없다. children은 그대로 렌더한다. DialogPortal을 실제로 쓰던 호출부는 없다. 타입도 Portal(@base-ui/react Portal)의 props에서 ComponentProps<"div">로 바뀌어, children 외의 props(like open)는 더 이상 받지 않는다(컴파일 오류).
- 공개 API 변경 2 — DialogContent의 children은 collapsible·tooltip과 같은 precedent로 ReactNode로 좁혔다(ui-sdk는 ReactNode | ((state) => ReactNode) 유니언을 받는다). 앱의 호출부는 전부 평문 노드를 넘기므로 컴파일 오류 없이 통과한다. 상태 함수 자식은 더 이상 전달할 수 없다. showCloseButton 옵션은 그대로다.
- data-slot 유지: ui-sdk는 파트별 슬롯(dialog-content/dialog-backdrop/dialog-close/dialog-title/dialog-description)을 자동으로 주입한다(파트 속성은 사용자 props보다 우선하는 것을 jsdom 실측으로 확인 — elementPropsFromAttrs는 core의 slot 속성을 user props보다 나중에 덮어쓴다). 래퍼가 기대하는 값을 유지하기 위해: (1) DialogOverlay는 render={<div data-slot="dialog-overlay" />}로 기존 슬롯 이름을 다시 선언한다(render 요소의 props가 파트 속성보다 이긴다 — popover/collapsible과 같은 패턴). (2) DialogContent의 닫기 버튼 슬롯은 파트가 그대로 주입하는 dialog-close를 그대로 쓴다. content·title·description·close의 data-slot은 ui-sdk가 그대로 주입한다.
- 내부 적응(공개 시그니처는 유지): (1) DialogContent의 children 좁힘으로 typeof children === "function" 런타임 분기를 제거했다(anti-slop no-runtime-typeof 위반). (2) DialogOverlay는 props를 쓰되 Portal 래퍼는 제거했다.
- 유지 동작: 포털에 닫힘/열림 애니메이션(data-open/data-closed + fade/zoom), showCloseButton 옵션(기본 true, false면 X 버튼 숨김), DialogFooter의 showCloseButton(기본 false, Close 버튼 표시), data-slot 관례(dialog-content/dialog-header/dialog-footer/dialog-close/dialog-overlay/dialog-title/dialog-description).
- 클래스: base 클래스에 임의값 max-w-[calc(100%-2rem)]가 남아 있다(기존 선행 줄 — 새 줄에 ratchet 규칙을 적용한다). README 치환 표를 따르진 않는다.
- 테스트: app/components/ui/overlays.test.tsx에 2건 추가 — (1) 트리거에서 열림 시 content·overlay가 포털에 mount되고 제목/설명이 렌더·aria-labelledby로 이름을 가지며, 닫기 X 버튼으로 닫히는지, (2) showCloseButton={false} 시 X 버튼이 숨고 footer의 Close 버튼이 남는지. jsdom 실측 통과(8/8).

## alert-dialog를 @ui-sdk/react 배포 컴포넌트로 교체 (2026-12-05)

- 결정: apps/agent/app/components/ui/alert-dialog.tsx를 @ui-sdk/react 0.1.0-beta.23 배포 컴포넌트(`@ui-sdk/react/alert-dialog`)로 교체했다. alert-dialog.tsx의 @shadcn/react·@base-ui/react import는 0건이 됐다.
- 공개 API 변경 1 — AlertDialogAction이 더 이상 평문 Button이 아니고 AlertDialogClose 파트(`value="confirm"`)가 됐다. 이전 Wrapping(shadcn) 형태의 액션 버튼은 다이얼로그를 닫지 않았고 소비자(card-peek·account-profiles·permission-mode-select·web·mcp)가 onClick에서 각자 상태를 닫았지만, ui-sdk AlertDialogAction은 onOpenChange를 통해 다이얼로그를 닫는다(Controlled mode에서는 소비자의 onClick이 같은 값을 다시 설정해 동작은 같다). 내부에서 Confirm/Close 계약이 함께 살면 소비자 코드는 수정 없이 그대로 동작한다.
- 공개 API 변경 2 — AlertDialogPortal이 아무 것도 렌더하지 않는 통과 컴포넌트가 됐다(2026-12-05 툴팁 통과 컴포넌트와 같은 성격). ui-sdk AlertDialog는 콘텐츠·배경을 top layer로 렌더하고 Portal을 요구하지 않는다. AlertDialogPortal은 호출부에서 직접 쓰이지 않는다(2026-12-05 전수 검색).
- data-slot 유지: AlertDialogAction/Cancel은 render 요소로 `data-slot="alert-dialog-action"`/`data-slot="alert-dialog-cancel"`을 명시한다(render 요소의 props가 파트 속성보다 이긴다 — 2026-12-05 대응 표와 동일한 관례, jsdom 실측). AlertDialogOverlay는 ui-sdk가 주입하는 `data-slot="alert-dialog-backdrop"`을 `render={<div data-slot="alert-dialog-overlay" />}`로 기존 슬롯 이름에 고정한다. AlertDialogContent·Title·Description·Header·Footer·Media 슬롯은 기존과 동일하다.
- children 타입: AlertDialogTrigger의 children은 ui-sdk 타입을 그대로 소비해 소비자(평문 노드)에는 타입 오류 없이 동작한다. Button variant/size 기본값(action: default/default, cancel: outline/default)은 이전과 같다.
- 테스트: app/components/ui/alert-dialog.test.tsx (jsdom, 3케이스 — 트리거로 열기와 슬롯 유지, 확인 버튼 onClick + 닫힘, 취소 버튼 닫힘) 통과.

## 리프 5개 래퍼의 render prop 조합 (2026-12-05)

- s1 회귀 수정: button·input·textarea·label·separator 래퍼가 자기 `render=`를 `{...rest}` 뒤에 놓아 호출자의 render prop을 조용히 버리는 문제가 있다. 래퍼가 내부적으로도 custom `data-slot` 재적용에 `render=`를 쓰기 때문에, 호출자 render와 data-slot 오버라이드를 조합하는 `composeRender` 한 함수로 합쳤다.
- 공개 API 유지: button·separator는 호출부가 render를 넘길 수 있었다(combobox의 InputGroupButton이 `render={<ComboboxTrigger />}`을 넘긴다). input·textarea·label는 props 타입에 render를 추가했다 — 타입상 render를 이미 받던 button·separator와 동일하게 호출자 render를 허용한다. 조합 전에는 호출자 render가 조용히 버려졌다.
- 조합 규칙: data-slot 오버라이드가 없으면 호출자 render를 그대로 파트에 넘겨 파트가 파트 속성과 합치게 한다(조합을 함수로 감싸면 파트의 props가 버려진다). data-slot 오버라이드가 있으면 요소 render는 `mergeProps(partProps, 요소의 props, { data-slot })`로 합친 뒤 cloneElement로 다시 적용하고, 함수 render는 파트 props·state로 호출해 요소를 구한 뒤 같은 규칙으로 data-slot을 다시 적용한다. 요소 render의 props가 파트 props보다 이긴다(요소 props 우선 규칙 유지), data-slot은 마지막에 적용돼 래퍼 관례를 유지한다.

## sheet → ui-sdk Drawer 교체 (2026-12-05)

- 결정: apps/agent/app/components/ui/sheet.tsx를 @ui-sdk/react 0.1.0-beta.23 배포 컴포넌트(`@ui-sdk/react/drawer`)로 교체한다. sheet.tsx의 @shadcn/react·@base-ui/react import는 0건이 됐다.
- 공개 API 변경 1 — SheetPortal은 더 이상 포털을 만들지 않는 API-호환 통과 컴포넌트가 됐다(dialog/alert-dialog와 동일 성격). ui-sdk Drawer는 backdrop·content를 자체 포털에 렌더하므로 Portal 래퍼가 필요 없다. children은 그대로 렌더한다.
- 공개 API 변경 2 — SheetContent의 children은 dialog와 동일한 선례로 ReactNode로 좁혔다(ui-sdk는 ReactNode | ((state) => ReactNode) 유니언을 받는다). 상태 함수 자식은 더 이상 전달할 수 없다. showCloseButton 옵션은 그대로다.
- data-slot 유지: ui-sdk Drawer는 drawer-trigger/drawer-content/drawer-title/drawer-description/drawer-close/drawer-viewport/drawer-backdrop을 자동으로 주입한다(2026-12-05 jsdom 실측). 래퍼가 기대하는 sheet-* 슬롯 7종은 render 요소로 기존 이름에 고정한다 — sheet(루트, display:contents wrapper), sheet-trigger·sheet-close(render={<button data-slot="sheet-*" />}), sheet-overlay·sheet-content(render={<div data-slot=… />}), sheet-title(render={<h2 …/>}), sheet-description(render={<p …/>}). render 요소의 props가 파트 속성보다 이긴다(popover/dialog와 같은 관례, jsdom 실측). SheetOverlay의 popover="manual"·z-index는 자동 주입 그대로다. sheet-header·sheet-footer는 자작 div로 유지하며 슬롯도 같다.
- side prop의 context 전달: Drawer의 side는 root(Drawer) 옵션이다. SheetContent가 받은 side를 root로 전달하기 위해, Sheet은 Drawer 루트 앞에 보통 context(SheetSideContext)를 제공하고 SheetContent는 마운트 시 이 context로 현재 side를 root에 알린다(Radix/Base UI 래퍼와 같은 패턴). 루트의 side 기본값은 "right". 결과적으로 SheetContent side prop은 여전히 SheetContent에 있고 root로 전달되는 구현이 바뀌었다.
- 내부 적응(공개 시그니처는 유지): SheetContent의 data-side 컨텍스트 전달은 공개 시그니처를 바꾸지 않는다. 래퍼는 SheetPortal 제거 후 children을 그대로 렌더한다.
- 소비자: sidebar.tsx(수정 금지), work-trace-panel.tsx, index.tsx, decision-inbox.tsx 등은 export 시그니처가 그대로라 수정하지 않았다. sidebar가 소비하는 Sheet/SheetContent/SheetHeader/SheetTitle/SheetDescription 시그니처는 그대로다.
- 테스트: app/components/ui/sheet.test.tsx (jsdom, 2케이스 — SheetTrigger로 열고 sheet-trigger·sheet-overlay·sheet-content·sheet-title·sheet-description·sheet-close 슬롯 확인, 닫기 버튼으로 시트가 닫히는지) 통과. decision-inbox.test.tsx에 jsdom용 ResizeObserver/getAnimations/ShadowRoot/HTMLSlotElement 같은 전역 스텁이 필요해 기존 관례(overlays.test.tsx)로 추가했다 — sheet 소비 테스트라서 같은 이유 때문에 같은 관례를 따른다.

## command(cmdk 제거) → ui-sdk Command, combobox → ui-sdk Combobox 교체 (2026-12-08)

- 결정: apps/agent/app/components/ui/command.tsx를 @ui-sdk/react 0.1.0-beta.23 배포 컴포넌트(`@ui-sdk/react/command`)로, combobox.tsx를 같은 버전의 `@ui-sdk/react/combobox`로 교체했다. 두 파일의 @shadcn/react·@base-ui/react·cmdk import는 0건이 됐다. command.tsx는 s4에서 교체된 dialog의 새 API(children을 ReactNode로 좁힌 DialogContent, showCloseButton)를 그대로 쓴다. combobox.tsx는 input-group(비대상, 수정 없음)을 그대로 import한다.
- 공개 API 변경 1 — Command의 `shouldFilter`가 `filter`로, `vimBindings` prop이 없어졌다(ui-sdk Command에 해당 옵션이 없다). 호출부 chat-composer.tsx를 `shouldFilter={false}` → `filter={false}`로 고치고 `vimBindings={false}`를 지웠다. `onValueChange`의 값이 `string | undefined`가 돼, 호출부는 `(value) => setHighlight(value ?? "")`로 받는다. 명령 목록을 여닫는 비제어 상태를 코드에서 잡으려면 `controller` prop이 필요해, chat-composer.tsx는 `useRef(createCommandController()).current`를 만들어 `controller`로 넘긴다(cmdk는 내부 상태만으로 충분했다).
- 공개 API 변경 2 — CommandItem의 선택 표시가 `data-selected`/`group-data-[checked=true]`에서 ui-sdk의 `data-highlighted`로 바뀌었다(cmdk의 "selected = 키보드 하이라이트" 의미를 ui-sdk가 그대로 쓴다). CommandItem이 그리던 체크 아이콘(`CheckIcon` + `group-data-[checked=true]`)은 ui-sdk CommandItem에 선택 상태 자체가 없어(체크박스 없는 단순 항목) 없앴다 — 체크가 필요한 소비자는 직접 아이콘을 children으로 넣는다. CommandGroup은 cmdk의 `[cmdk-group-heading]` 속성 선택자 대신 `heading` prop을 받아 ui-sdk `CommandGroupLabel`로 렌더한다(공개 prop 이름은 그대로 `heading`).
- combobox 공개 API 변경 1 — `itemToStringLabel` → `itemToLabel`(ui-sdk 이름), `isItemEqualToValue`의 콜백 인자 이름을 `(itemValue, value)`로 맞췄다(동작은 그대로, 실질은 이름만). 루트 Combobox에 `items`(데이터 목록 자동 렌더용)를 더 이상 넘기지 않는다 — ui-sdk Combobox는 `items`를 주지 않고 `ComboboxItem` 자식을 직접 렌더해도 라벨/키워드로 필터링하므로(각 Item의 `label`로 등록), card-peek.tsx의 `transferTargets`(readonly 배열)를 `items`로 넘기면 ui-sdk의 가변 배열 타입과 맞지 않는 문제(TS4104)도 함께 해소된다.
- combobox 공개 API 변경 2(패러다임 충돌, 사용자 결정 2026-12-08) — Base UI Combobox의 항목별 함수 children(`<ComboboxList>{(item) => <Item/>}</ComboboxList>`)이 ui-sdk ComboboxList엔 없다(children은 ReactNode 아니면 `(state: ComboboxContentState) => ReactNode`이고 `state`는 목록 상태이지 항목이 아니다). card-peek.tsx를 `{transferTargets.map((target) => <ComboboxItem key={…} value={target} label={target.label}>…</ComboboxItem>)}` 배열 map JSX로 고쳤고, 각 ComboboxItem에 `label`을 명시해(내용이 평문 텍스트가 아닌 `<span>`이라) 필터링·선택 후 입력란 표시용 라벨을 보장한다.
- 제네릭 파트: ComboboxItem·ComboboxChip은 제네릭(`<T>`)이라 평범한 함수 래퍼로 감싸되, `React.ComponentProps<typeof X>`로 타입을 뽑지 않고 ui-sdk가 내보내는 `ComboboxItemProps<T>`/`ComboboxChipProps<T>`를 직접 받는다. Combobox 루트는 `ComboboxPrimitive`를 `Combobox`란 이름으로 그대로 재노출한다(제네릭 함수라 래퍼를 씌우면 타입 매개변수가 사라진다). `createComboboxController`/`ComboboxController`도 함께 재노출해 제어가 필요한 소비자가 쓸 수 있게 했다(chat-composer의 `createCommandController` 패턴과 동일).
- children 타입 좁힘: ComboboxTrigger는 다른 리프 래퍼(2026-12-05 기록)와 같은 이유로 `children`을 `WithNodeChildren`(ReactNode로 좁힌 타입)으로 받는다 — children과 ChevronDownIcon을 함께 렌더하면 TS가 children의 상태-함수 변형과 JSX children 배열을 섞어 형식 오류를 내기 때문이다(select.tsx·dropdown-menu.tsx의 기존 `WithNodeChildren` 패턴을 combobox.tsx에도 추가했다).
- data-slot 유지: command 쪽(command, command-input-wrapper, command-input, command-list, command-empty, command-group, command-group-label, command-separator, command-item, command-shortcut)과 combobox 쪽(combobox-value, combobox-trigger, combobox-clear, combobox-input, combobox-content, combobox-list, combobox-group, combobox-label, combobox-empty, combobox-separator, combobox-chips, combobox-chip, combobox-chip-remove) data-slot은 그대로다. variant(default/composer)도 그대로다.
- 테스트: 기존 chat-composer.test.tsx(Command 소비, `/명령` 자동완성·화살표 이동)와 card-peek의 보드 테스트가 새 API로도 그대로 통과한다. combobox 자체의 behavior 테스트는 이 시점엔 추가하지 않았다 — 2026-12-08 기록에서 바로잡았다.

## command·combobox 교체 정정 (2026-12-08)

- 배경: 2026-12-08 기록 이후 검증에서 combobox.tsx가 스타일·구조를 잃은 채 커밋됐다(ComboboxContent가 `isolate z-50`만 남고 `group/combobox-content`·팝업 배경·둥근 모서리·그림자·링·너비·애니메이션 클래스가 빠졌고, ComboboxEmpty는 이 그룹 클래스에 의존해 빈 상태가 영영 보이지 않았다. ComboboxItem은 data-slot·강조/비활성/레이아웃 클래스·선택 체크 표시가 없는 통과형이었고, ComboboxChip은 클래스·className 병합이, ComboboxClear는 XIcon과 InputGroupButton 렌더가 빠져 빈 버튼이었다). 2026-12-08 기록은 이 손실을 담지 못했고, "기존 테스트가 이미 combobox의 실제 동작을 검증한다"는 문장도 틀렸다 — chat-composer.test.tsx는 Command만 쓰고, card-peek의 보드 테스트는 콤보박스를 열어 거르고 고르는 동작까지 jsdom으로 확인하지 않는다(card-peek 테스트 존재 자체를 확인하지 못했다).
- 복구: ComboboxContent의 팝업 클래스(`bg-popover`, `rounded-lg`, `shadow-md`, `ring-1 ring-foreground/10`, `w-(--anchor-width)` 등 README 치환표의 CSS 변수 폼, `data-open`/`data-closed` 애니메이션)와 `group/combobox-content`를 되살렸다. ComboboxItem에 `data-slot="combobox-item"`, 강조/비활성/레이아웃 클래스, 그리고 ui-sdk가 내보내는 `ComboboxItemIndicator`(`CheckIcon`)로 선택 체크 표시를 되살렸다. ComboboxChip의 클래스·className 병합, ComboboxClear의 `XIcon`+`render={<InputGroupButton variant="ghost" size="icon-xs" />}`를 되살렸다.
- README 치환 정정 — ComboboxEmpty의 빈 상태 클래스는 `group-data-empty/combobox-content:flex`(조상의 `data-empty`를 보는 셀렉터)가 아니라 `data-empty:flex`(자기 자신의 `data-empty`)로 고쳤다. jsdom 실측(2026-12-08)에서 ui-sdk ComboboxEmpty가 필터 결과가 없을 때 조상이 아니라 자기 자신에 `data-empty` 속성을 단다 — Base UI 시절 셀렉터를 그대로 베낀 것이 틀렸다.
- README 교정: Interface의 combobox·command 항목을 ui-sdk 기준으로 고쳤다 — combobox의 `ComboboxCollection`·`ComboboxChipsInput`·`useComboboxAnchor`는 ui-sdk에 대응 export가 없어 이미 없앴던 것인데 README가 Base UI 시절 목록 그대로였다(이번에 고쳤다). command 항목의 "`cmdk` 기반"도 ui-sdk 기반으로 고쳤다.
- 테스트: apps/agent/app/components/ui/combobox.test.tsx(jsdom, 1케이스)를 추가해 트리거로 열고, 입력에 타이핑해 라벨로 거르고(안 맞는 항목은 `hidden` 속성이 붙는다), 항목을 골라 입력란에 라벨이 뜨는지, 아무것도 안 맞을 때 `ComboboxEmpty`가 `data-empty`를 달고 모든 항목이 숨는지를 확인한다. `cd apps/agent && vp test`로 전체 57개 파일 212개 테스트, `pnpm typecheck`로 통과를 확인했다. 이 테스트를 쓰며 `@effect/vitest`의 맨 `it(name, () => Effect.gen(...))`은 Effect를 실행하지 않고(반환값이 Promise가 아니라서 vitest가 기다리지 않는다) 항상 통과로 보인다는 것, `it.live`(또는 `it.effect`)를 써야 실제로 돌고 실패한다는 것을 확인했다 — 기존 dropdown-menu.test.tsx 등 맨 `it`을 쓰는 파일은 이 문제가 있을 수 있어 별도 확인이 필요하다(이 카드 범위 밖이라 고치지 않았다).
  - 정정(2026-12-08, 카드 s13): 확인했다. `apps/agent/app/components/ui/*.test.tsx` 전체에서 맨 `it(...)` 형태가 남아 있던 파일은 dropdown-menu.test.tsx 하나였다(다른 모든 테스트는 이미 `it.live`/`it.effect`를 쓰고 있었다). 그 파일의 3케이스를 `it.live`로 고치고 실행해 드러난 결함은 바로 위 2026-12-04 섹션의 정정에 적었다 — data-slot 강제 덮어쓰기(dropdown-menu.tsx/select.tsx의 `forceSlot` ref로 수정)와 jsdom 글로벌 부족(테스트 하네스 보강) 두 가지였다.

## shadcn→ui-sdk 1:1 대응 22개 교체 — 취합 요약 (2026-12-08)

이 섹션은 Goal(1:1 대응 22개를 `@ui-sdk/react` 0.1.0-beta.23 exact pin으로 교체)의 각 카드가 날짜별로 남긴 결정을 한곳에 모은 것이다. 세부 근거는 각 날짜 섹션을 본다.

- 공개 API 변경 없이 라이브러리만 바뀐 것(2026-12-02~05 여러 카드): button, input, textarea, label, separator, switch, toggle, progress, scroll-area, popover. 다섯 리프 래퍼(button·input·textarea·label·separator)는 호출자 `render` prop과 래퍼 내부의 `data-slot` 재적용을 `composeRender` 한 함수로 조합한다(2026-12-05 s1 회귀 수정).
- 공개 API가 바뀐 것:
  - dialog(2026-12-05) — DialogPortal이 통과 컴포넌트가 됨(children 외 props 제거), DialogContent의 children을 ReactNode로 좁힘.
  - alert-dialog(2026-12-05) — AlertDialogAction이 평문 Button에서 AlertDialogClose 파트(`value="confirm"`)로 바뀜(onOpenChange로 닫힘), AlertDialogPortal이 통과 컴포넌트가 됨.
  - sheet(2026-12-05) — SheetPortal이 통과 컴포넌트가 됨, SheetContent의 children을 ReactNode로 좁힘, side prop이 context로 Drawer 루트에 전달되도록 내부 구현이 바뀜(공개 시그니처는 유지).
  - collapsible(2026-12-05) — children을 ReactNode로 좁힘.
  - tooltip(2026-12-05) — TooltipProvider가 통과 컴포넌트가 됨, delay 기본값(0)을 Tooltip 루트가 이어받음, TooltipContent가 닫혀도 DOM에 남고 hidden으로 숨음(이전은 포털 언마운트).
  - hover-card(2026-12-05) — delay/closeDelay가 HoverCardTrigger가 아니라 HoverCard 루트가 받음(context-meter.tsx만 수정).
  - tabs(2026-12-05) — 선택 표시가 data-active에서 ui-sdk의 data-selected로 바뀜, orientation 클래스 선택자가 바뀜.
  - field(2026-12-05) — FieldLabel이 호출자 htmlFor가 있으면 ui-sdk 자동 배선을 건너뛰고 자작 Label로 폴백(공개 시그니처는 유지, 내부 배선만 다름).
  - dropdown-menu(2026-12-04) — Menu로 이름만 다른 1:1 대응, children을 ReactNode로 좁힘(Trigger/CheckboxItem/SubTrigger/RadioItem), CheckboxItem value가 선택적(없으면 useId fallback), 체크 아이콘은 MenuItemIndicator로 재구성, DropdownMenuPortal 제거(교체 전 15개 → 14개, ui-sdk Menu는 포털 래퍼가 필요 없다 — 2026-12-08 통합 카드에서 바로잡아 추가).
  - select(2026-12-04) — SelectScrollUpButton/SelectScrollDownButton 제거(ui-sdk Select에 대응 없음, 교체 전 10개 → 8개), onValueChange가 string | null을 줌. (2026-12-04 섹션 본문의 "공개 API 변경: 없다"는 틀렸다 — 위 2026-12-04 섹션에 정정을 덧붙였다.)
  - command(2026-12-08) — cmdk 제거, shouldFilter→filter, vimBindings 제거, onValueChange가 string | undefined, 비제어 상태 제어용 controller prop 추가(createCommandController), 선택 표시가 data-selected/체크 아이콘에서 data-highlighted로 바뀜(체크 아이콘은 없앰), CommandGroup의 heading prop은 유지.
  - combobox(2026-12-08, 같은 날 정정) — itemToStringLabel→itemToLabel, 루트에 items를 넘기지 않고 ComboboxItem을 직접 렌더, 항목별 함수 children(패러다임 충돌, 사용자 결정 2026-12-08)을 배열 map JSX로 전환(card-peek.tsx), ComboboxTrigger의 children을 ReactNode로 좁힘, ComboboxCollection·ComboboxChipsInput·useComboboxAnchor export 제거(ui-sdk에 대응 export가 없어 없앰, 교체 전 93fa7ae6^ 16개 → 지금 13개 + createComboboxController·ComboboxController 추가, 2026-12-08 통합 카드에서 바로잡아 추가).
- 패러다임 충돌로 호출부를 고친 것(사용자 결정 2026-12-08): combobox의 항목별 함수 children → card-peek.tsx의 배열 map JSX. command의 shouldFilter/vimBindings → chat-composer.tsx의 filter/controller.
- 검증(이 통합 카드, 2026-12-08): `pnpm typecheck` 통과. `cd apps/agent && vp test` 57개 파일 212개 테스트 통과(server 테스트 4개 — launch-project·serve·dev-hmr-api-recovery·dev-process — 는 127.0.0.1 listen() 샌드박스 차단으로 제외). `vp check`는 이 워크트리에서 effecttsgo 패치 미적용으로 커맨드 목록의 우회(`../../node_modules/.bin/effect-tsgo vp check`)로 실행했다 — 포매팅은 통과, 린트는 이 카드에서 dropdown-menu·combobox·sheet·field 테스트의 effecttsgo(async-function/global-timers/new-promise) 9건과 anti-slop(require-safety-comment) 5건, 미사용 import 4건, typescript(unbound-method) 1건, command.tsx의 shadcn(require-static-classes) 1건을 고쳐 29개 오류·6개 경고에서 1개 오류로 줄였다. 그 1건 — combobox.tsx의 `ComboboxChip`(제네릭 `<T>`) 함수가 함수 바디 안에서 `className`을 구조분해하고 나머지를 `{...chip}`으로 스프레드하는 지점에서 `shadcn(require-static-classes)`가 "Dynamically built className on <ComboboxChip> cannot be checked"로 걸렸던 것 — 은 그 구조분해를 함수 바디에서 매개변수 목록으로 옮겨(`function ComboboxChip<T>({ showRemove, className, children, ...chip }: ...)`) 고쳤다. 매개변수 목록에서 바로 구조분해하니 `shadcn(require-static-classes)`가 className 리터럴을 정적으로 추적할 수 있게 됐다. 이 수정 뒤 `../../node_modules/.bin/effect-tsgo vp check`는 포매팅 330개 파일 통과, 린트 292개 파일에서 경고·오류 0건을 보고한다.
- 남은 범위: 부분 대응 6개(toggle-group, button-group, attachment, prompt-input, input-group, sidebar)와 레이아웃·장식 10개는 이 Goal의 대상이 아니라 여전히 `@base-ui/react`를 쓴다.
  - 정정(2026-12-08, 카드 s13): 위 \"57개 파일 212개 테스트 통과\"의 개수 자체는 맞지만, dropdown-menu.test.tsx의 3케이스는 맨 `it(...)`라 Effect가 실행되지 않은 채 통과로 집계됐다(2026-12-04 섹션의 정정 참고). `it.live`로 고쳐 실제로 돌리자 두 가지 래퍼 결함(Menu/Select 파트의 data-slot 강제 덮어쓰기, jsdom 글로벌 부족)이 드러나 함께 고쳤다 — 지금은 212개 모두 실제로 실행되고 통과한다(`cd apps/agent && vp test` 재확인).

## o2 보완: 트리거 상태 속성 panel-open/popup-open → data-open/data-closed (2026-12-08)

- 배경: 검증자 o2가 Collapsible과 Menu(dropdown-menu)의 교체(위 2026-12-05/04 기록)가 라이브러리만 바꾸고 호출부의 Tailwind 선택자를 Base UI 시절 상태 속성(`data-panel-open`, `data-popup-open`)에 그대로 남겨 둔 것을 짚었다(not_met). ui-sdk 0.1.0-beta.23은 Collapsible 트리거·패널과 Menu 트리거에 `data-panel-open`/`data-popup-open`을 달지 않고 `data-open`/`data-closed`만 단다(`node_modules/@ui-sdk/react` docs/components/collapsible.md "Data Attributes" 절, menu.md "MenuTrigger"/"MenuContextTrigger" 절 — MenuSubTrigger 같은 MenuContent 계열은 `data-open`/`data-closed`를 그대로 쓰되, MenuContent 전용인 `data-starting-style`/`data-ending-style`은 그대로 유효하다).
- 사용처 호환 기준(2026-12-06 사용자 결정)에 따라 라이브러리가 아니라 호출부 15곳을 ui-sdk 속성으로 맞췄다: `group-data-[panel-open]:`/`group-data-panel-open:` → `group-data-open:`(board-panel.tsx, board/card-peek.tsx, board/project-board.tsx, waiting-notifications.tsx, workflow-panel.tsx, account-profiles.tsx, sidebar.tsx×3, report-bundle.tsx, improvements.tsx, mcp-tool-hints.tsx, failure-details.tsx), `data-popup-open:` → `data-open:`(account-switcher.tsx), `data-[panel-open]:`/`data-popup-open:` 중복 → `data-open:`(components/ui/dropdown-menu.tsx의 DropdownMenuSubTrigger — 이미 붙어 있던 `data-open:` 클래스와 중복이라 옛 이름만 지웠다). 모든 자리에서 `group` 클래스가 상태를 받는 ui-sdk 트리거 자신(CollapsibleTrigger 또는 그 `render`로 감싼 Button)에 걸려 있는 것을 확인했다(옮길 필요 없었다).
- settings-dialog.tsx:299의 `TabsContent`(`data-ending-style:hidden`)는 짚은 범위에 포함됐으나, ui-sdk tabs.md "Animation" 절에 따르면 TabsPanel(`components/ui/tabs.tsx`의 `TabsContent`가 그대로 얹는 파트)이 실제로 `data-starting-style`/`data-ending-style`을 내므로 Base UI 전용 속성이 아니었다 — 고치지 않았다. 같은 종류의 Base UI 전용 속성(`data-highlighted`, `data-checked`)이 쓰인 combobox.tsx·command.tsx·switch.tsx·field.tsx는 ui-sdk 문서(menu.md "Styling", switch 자체 문서)에서 ui-sdk가 그대로 내는 속성임을 확인해 대상에서 뺐다.
- 테스트: `components/ui/overlays.test.tsx`의 기존 collapsible 열기 테스트에 트리거 자신의 `data-open` 단언을 추가했다(패널의 `data-open`만 보던 것에, `group`이 걸리는 트리거의 `data-open`도 보도록). 새 테스트 파일은 만들지 않았다.
- 검증(이 카드, 2026-12-08): `apps/agent/app` 전체에서 `panel-open`·`popup-open` 문자열 0건(검색 확인, 부분 대응 파일에도 없었다). `pnpm typecheck`, `cd apps/agent && vp test`, `cd apps/agent && vp check` 통과(server 테스트 4개 — launch-project·serve·dev-hmr-api-recovery·dev-process — 는 127.0.0.1 listen() 샌드박스 차단으로 제외).

## s14 보완: `data-selected` 변형 셀렉터가 ui-sdk의 빈 문자열 값과 어긋남 (2026-12-08)

- 정정(위 2026-12-05 "상태 속성 이식(tabs)" 기록, 2026-12-08 카드 s14): 그 기록은 "`data-active:`→`data-selected:`로 고쳤다"까지만 확인했고, `node_modules/shadcn/dist/tailwind.css`가 app.css에 들여오는 `@custom-variant data-selected { &:where([data-selected="true"]) { @slot; } }`가 **리터럴 `"true"` 값만** 본다는 것, 그리고 ui-sdk tabs(`@ui-sdk/core` 0.1.0-beta.23 `dist/components/tabs/tabs.js`의 `tab`/`panel` 슬롯 attrs)가 선택된 탭에 `data-selected=""`(빈 문자열, `data-open`/`data-checked`와 같은 존재-여부 관례)만 내고 리터럴 `"true"`는 절대 내지 않는다는 것은 짚지 못했다. 그래서 선택자가 실제로는 한 번도 일치하지 않았고, 선택된 탭의 배경·글자색·밑줄(`data-selected:bg-background` 등, tabs.tsx)이 교체 뒤로 계속 빠져 있었다. o2/s13 카드의 "2026-12-05 teabs 교체 확인"은 `data-selected` 속성이 달리는지(존재 확인)만 봤고 Tailwind가 실제로 그 값에 선택자를 일치시키는지는 보지 않아 이 결함을 놓쳤다.
- 대조표 — shadcn/tailwind.css가 재정의하는 9개 `@custom-variant`(`data-open`/`data-closed`/`data-checked`/`data-unchecked`/`data-selected`/`data-disabled`/`data-active`/`data-horizontal`/`data-vertical`)만 ui-sdk 쪽 값과 실제로 다를 수 있다(이름이 같은 다른 `data-*:` 클래스는 Tailwind의 일반 존재-여부 변형이라 값과 무관하게 일치한다). 22개 대상 파일과 그 호출부(s11의 group-data-open 13곳·data-open 1곳, settings-dialog.tsx의 data-ending-style 포함)를 뒤져 이 9개 중 실제로 쓰는 것과 ui-sdk 소스(`@ui-sdk/core` dist)가 내는 값을 맞댔다:
  - `data-open`/`data-closed` — shadcn: `[data-state="open"|"closed"]` 또는 `[data-open|data-closed]:not(...="false")`(OR, 존재-여부도 받음). ui-sdk: `foundation/kernel/attrs.js`의 `openAttrs`·`foundation/motion/presence.js`의 `writeOpen`이 `data-open=""`/`data-closed=""`만 토글(리터럴 "false" 없음) — 일치. 쓰는 곳: dialog·alert-dialog·sheet·dropdown-menu·popover·hover-card·tooltip·combobox·select·collapsible·settings-dialog 등.
  - `data-checked`/`data-unchecked` — shadcn: 위와 같은 OR 패턴. ui-sdk: `foundation/kernel/attrs.js`의 `checkedAttrs`가 `data-checked=""`/`data-unchecked=""`만 토글 — 일치. 쓰는 곳: switch.tsx, field.tsx(`has-data-checked`).
  - `data-disabled` — shadcn: 같은 OR 패턴. ui-sdk: `foundation/forms/toggle-control.js`의 `toggleDataAttrs`, `components/tabs/tabs.js`의 tab attrs 등 모두 `data-disabled=""`만 토글 — 일치. 쓰는 곳: combobox·dropdown-menu·select·switch.tsx.
  - `data-selected` — shadcn: `[data-selected="true"]`만(OR 없음, 유일하게 리터럴 값 하나만 받는다). ui-sdk: `components/tabs/tabs.js`의 `tab`/`panel` 슬롯이 `data-selected: selected ? "" : void 0`로 빈 문자열만 낸다 — **불일치(이 카드가 고친 결함)**. 쓰는 곳: tabs.tsx만.
  - `data-active` — 22개 대상 파일·호출부에는 없다(sidebar.tsx·message-scroller.tsx뿐, 둘 다 이 Goal 비대상이라 카드 범위 밖).
  - `data-horizontal`/`data-vertical` — shadcn: `[data-orientation="horizontal"|"vertical"]`. ui-sdk: `components/separator/separator.js`가 `data-orientation`에 정확히 그 문자열을 낸다 — 일치(separator.tsx가 자신의 `data-horizontal`/`data-vertical` 속성도 같이 달지만 셀렉터가 쓰는 건 `data-orientation` 쪽이라 중복일 뿐 깨지지 않는다). scroll-area.tsx의 ScrollBar도 같다.
  - 그 밖에 22개 파일이 쓰는 `data-highlighted`(combobox·command), `data-pressed`(toggle), `data-empty`(combobox), `data-inset`/`data-variant`(dropdown-menu), `data-starting-style`/`data-ending-style`(위 o2 보완에서 이미 확인) 등은 이 9개 밖이라 Tailwind 기본 존재-여부 변형으로 컴파일되고, ui-sdk도 전부 빈 문자열("")만 토글해 값과 무관하게 일치한다.
- 고친 것 — app.css에 `data-selected` 커스텀 변형을 프로젝트에서 다시 정의했다(`@theme`/`@utility` 뒤, `@custom-variant dark` 다음): `&:where([data-selected="true"])`(기존 리터럴 값과도 호환)와 `&:where([data-selected]:not([data-selected="false"]))`(ui-sdk의 빈 문자열 값)를 OR로 묶었다 — `data-checked`/`data-open` 등 나머지 8개가 이미 쓰는 것과 같은 패턴이다. `node_modules`의 shadcn/tailwind.css 자체는 고치지 않았다(이 Goal·no-arbitrary-values 규칙 모두 node_modules 수정을 요구하지 않는다). Tailwind 임의값(`data-[data-selected=...]:`) 대신 이 방식을 골랐다 — README 치환 표에 올릴 재사용 가능한 이름 있는 변형이 되고, tabs.tsx의 기존 `data-selected:` 클래스를 한 글자도 고치지 않고 그대로 살린다. tabs.tsx 자체는 고치지 않았다(클래스는 이미 맞고, 어긋난 것은 변형의 정의 쪽이었다).
- 테스트: `components/ui/overlays.test.tsx`의 tabs 테스트가 속성 존재(`.not.toBeNull()`)뿐 아니라, 고친 변형이 컴파일되는 셀렉터 문자열(`[data-selected="true"], [data-selected]:not([data-selected="false"])`)에 `Element.matches()`로도 일치하는지, 그리고 선택되지 않은 탭(트리거·패널 모두)은 일치하지 않는지를 단언하도록 보강했다. jsdom은 Tailwind를 돌리지 않아 컴파일된 CSS 자체는 보지 못하므로, app.css에 적은 셀렉터 문자열을 테스트에도 그대로 적어 둘이 같은 문장을 겨냥하게 했다(둘 중 하나만 고치면 어긋난다는 한계는 남는다).
- README 정정: `## Interface`의 `tabs` 항목(2026-12-05 기록)에 app.css의 `data-selected` 재정의를 덧붙였다 — 선택된 탭 표시가 `data-selected`라는 것 자체는 맞았지만, shadcn/tailwind.css의 원래 변형이 리터럴 `"true"`만 보고 ui-sdk의 빈 문자열과 어긋났다는 것과 그 교정은 빠져 있었다.
- 검증(이 카드, 2026-12-08): `pnpm typecheck`, `cd apps/agent && vp test`, `cd apps/agent && vp check`(effecttsgo 우회 필요 시 `cd apps/agent && ../../node_modules/.bin/effect-tsgo vp check`) 통과(server 테스트 4개 제외, 결과는 이 카드의 보고에 적는다).

### s14 보완의 보완: 값을 지정한 `data-[…=true]` 변형도 같은 이유로 어긋나 있었다 (2026-12-08)

- 정정(위 s14 보완 기록, 2026-12-08 카드 s14 2번째 시도): 대조표가 shadcn이 `@custom-variant`로 **재정의**하는 9개 이름 변형만 다뤘고, 값을 직접 지정하는 Tailwind 임의값 변형(`data-[attr=value]:`, 이 저장소 이름으로는 "값을 지정한 `data-[…=true]` variant")은 보지 않았다. 이것도 리터럴 `=true`만 보는 선택자라 ui-sdk의 빈 문자열 값과 같은 이유로 어긋난다 — shadcn `@custom-variant` 9개와 겹치지 않는 별개의 결함 종류다. 남아 있던 곳 둘:
  - `command.tsx:178`의 `data-[disabled=true]:pointer-events-none`·`data-[disabled=true]:opacity-50` — ui-sdk `CommandItem`(`@ui-sdk/core` dist `foundation/lists/autocomplete-core.js`가 쓰는 공통 disabled attrs)은 비활성 항목에 `data-disabled=""`만 낸다. 리터럴 선택자가 한 번도 일치하지 않아 비활성 명령의 커서·반투명 처리가 빠져 있었다.
  - `field.tsx:61`의 `data-[invalid=true]:text-destructive`, `field.tsx:105`·`146`의 `group-data-[disabled=true]/field:opacity-50`, `label.tsx`의 `group-data-[disabled=true]:pointer-events-none`·`opacity-50` — ui-sdk `Field` 루트(`@ui-sdk/core` dist `components/field/field-attrs.js`)는 `data-invalid=""`·`data-disabled=""`만 낸다. 같은 이유로 invalid 필드의 글자색, disabled 필드의 라벨·타이틀 반투명 처리가 빠져 있었다.
- 고친 것 — 세 파일 모두 리터럴 값 선택자를 Tailwind가 이미 제공하는 존재-여부 변형으로 바꿨다(새 project custom-variant는 필요 없다, app.css는 건드리지 않았다): `data-[disabled=true]:` → `data-disabled:`, `data-[invalid=true]:` → `data-invalid:`, `group-data-[disabled=true]/field:` → `group-data-disabled/field:`, `group-data-[disabled=true]:` → `group-data-disabled:`. `vp build`로 `apps/agent`를 실제로 빌드해 컴파일된 CSS(`build/client/assets/root-*.css`)를 읽어 확인했다: `.data-invalid\:text-destructive[data-invalid]{...}`(단순 존재 선택자), `.data-disabled\:pointer-events-none:where([data-disabled=true]),...:where([data-disabled]:not([data-disabled=false]))`(OR, 값 없이도 일치), `.group-data-disabled\/field\:opacity-50:is(:is(:where(.group\/field):where([data-disabled=true]),:where(.group\/field):where([data-disabled]:not([data-disabled=false]))) *)`(그룹 변형도 같은 OR) — 세 선택자 모두 ui-sdk의 빈 문자열 값에 일치한다.
- Field의 공개 API를 넓혔다(2026-12-08, 추가 전용): `field.tsx`의 `Field` prop 타입을 `React.ComponentProps<"div"> & VariantProps<typeof fieldVariants>`에서 `React.ComponentProps<typeof FieldPrimitive> & VariantProps<typeof fieldVariants>`로 넓혀 ui-sdk의 `disabled`/`invalid`/`name` 옵션을 타입으로도 받게 했다. 이전에도 `...props` spread로 런타임엔 전달됐지만 타입엔 없어 호출부가 못 썼다. 테스트가 이 상태를 실제로 켜 보려고 필요했고, 기존 호출부를 깨지 않는 추가뿐이라 결정으로만 남긴다.
- 테스트: `overlays.test.tsx`에 `it.live` 4개를 더했다 — command의 비활성/활성 항목이 `DATA_DISABLED_SELECTOR`(`vp build` 결과에서 그대로 옮긴 `[data-disabled=true], [data-disabled]:not([data-disabled=false])`)에 각각 일치/불일치함, field의 invalid/valid 루트가 `DATA_INVALID_SELECTOR`(`[data-invalid]`)에 각각 일치/불일치함, disabled Field 안의 FieldLabel이 `GROUP_FIELD_DATA_DISABLED_DESCENDANT_SELECTOR`(group/field named)에 일치하고 enabled Field 안은 불일치함, `@ui-sdk/react/field`의 raw Field에 수동으로 `className="group"`을 얹어 disabled로 만든 안의 Label이 `GROUP_DATA_DISABLED_DESCENDANT_SELECTOR`(unnamed group, label.tsx 전용)에 일치하고 enabled는 불일치함. 모두 tabs 테스트와 같은 패턴(선택자 문자열은 `vp build` 결과에서 가져와 app.css와 별개로 고정, jsdom은 CSS를 돌리지 않으므로 속성 값과 선택자 문자열을 직접 맞댄다). `vp test`로 12개 전체(overlays.test.tsx) 통과 확인.
- README 정정: `## Interface`의 command·field·label(Input/Label/Separator) 항목에 각 선택자 정정을 덧붙였고, `data-disabled:`/`data-invalid:`/`group-data-disabled(/field)?:`로의 치환을 `## Invariants` 임의값 치환 표 절에도 적었다(이전 시도는 Invariants에만 적고 치환 표에는 빼먹었다 — 이번 검증 반려 사유). 기존 tabs 기록도 같은 치환 표 절에 `@custom-variant data-selected` 추가를 한 줄 더 적었다(이전에는 Invariants에만 있었다).
- 검증(이 카드, 2026-12-08 2번째 시도): `pnpm typecheck`(통과), `cd apps/agent && vp test`(61개 파일·232개 테스트 통과), `cd apps/agent && vp check`는 `Unknown plugin: effecttsgo`로 실패해 `cd apps/agent && ../../node_modules/.bin/effect-tsgo vp check`로 우회(포맷 337개 파일, lint 299개 파일 통과). server 테스트 4개(launch-project·serve·dev-hmr-api-recovery·dev-process)는 지시대로 제외했다(`vp test`가 agent 앱 테스트만 돌려 서버 테스트는 원래 범위 밖이었다).

## Work Trace가 에이전트의 대화와 끝난 작업을 보인다 (2026-12-05)

- 결정: 하위 에이전트의 대화는 채팅과 같은 화면 메시지 모양(`ChatMessage`)과 페이지(`limit`, `before`, `older`)로 준다. `subagentTranscript`가 아이의 thread를 `chatSnapshot`으로 읽는다. 이름 있는 에이전트는 여러 작업이 thread 하나를 함께 쓰고 저장된 메시지에 run id가 없어 작업마다 자를 수 없으므로, 작업 상세의 칸은 "에이전트의 대화 전체(다른 작업 포함)"로 보인다.
- 결정: 서버의 heartbeat 단계 문구는 영어로 둔다. 부모 모델에게 가는 요약과 같은 값이기 때문이다. 화면은 클라이언트의 고정 표(`stepLabel`)로 옮기고, 표에 없는 문구는 그대로 보인다. 서버 문구를 바꾸면 표도 바꾼다.
- 결정: 멈추거나 끝난 작업(interrupted·resumable·completed·failed·cancelled)도 Work Trace 목록에 "멈추거나 끝난 작업"으로 남긴다. 보관하거나 삭제한 작업은 뺀다.
- 사용자: "서브에이전트 work trace가 실행 중 외에는 무엇도 보여주지 않는다."(계획 066)

## 실패한 run 뒤에 온 알림과 보드 호출은 대화를 깨운다 (2026-12-06)

- 결정: 대화의 마지막 run이 실패했고(서버 재시작으로 끊긴 것 제외) 그 run의 재시도 대기가 기다리지도 저장될 참이지도 않으면, 그 run이 끝난 뒤에 온 `wake` 알림(작업의 끝, 다른 대화의 메시지)과 지금 Goal의 보드 호출이 끝난 run 뒤처럼 새 run을 연다. 연 run은 기다리던 알림을 모두 전한다. 실패 전에 온 것만 있으면 깨우지 않는다. 같은 이유로 또 실패한 run 뒤에 끝없이 다시 돌지 않게 하기 위해서다.
- 그대로 둔 것: 실패한 턴 자체를 자동으로 다시 돌리지 않는다(공급자 재시도 대기는 예외, "끊긴 실행은 사람에게 묻지 않고 이어 간다"). 실패 뒤 붙잡힌 사용자 메시지는 붙잡힌 채로 둔다. 알림 run은 Plan을 승인하지 않고, 실패로 멈춘 Goal(`stopped(run_failed)`)의 보드를 시작하지 않는다. 재시도 대기가 있거나 아직 저장되기 전이면 재시도 run이 먼저 돌고 알림을 함께 전한다. 대기를 읽지 못하면 대기가 있는 것으로 본다. 사용자의 취소(`parent_notification_holds`)와 `aborted`는 바꾸지 않았다.
- 비교: T3 Code는 직전 턴이 실패해도 새 알림이 쉬는 스레드를 바로 깨우고, 실패로 붙잡는 것은 이미 줄에 있던 run뿐이다. Orca는 채팅 coordinator면 실패한 턴 뒤 사람이 이어 갈 때까지 붙잡고, 터미널 coordinator면 붙잡지 않는다.
- 사용자: "그 알람이 다음 채팅에 전송되게 하니까 오케스트레이션 알림도 바로 전송이 안 돼서 불편하다." (계획 067)

## 채팅의 멈춤은 그 대화의 보드도 일시 중지하고, Goal 재개가 대화를 다시 깨운다 (2026-12-06)

- 결정: 사용자가 채팅의 멈춤을 누르면(편집기의 멈춤 포함) hold를 건 뒤, 그 대화의 Goal이 보드로 돌고 있으면 Goal을 일시 중지하고(`controlGoal("pause")`), `in_progress` 카드를 모두 `ready`로 옮긴 뒤 agent를 멈춘다(`KanbanOrchestrator.stopCards`). 그 delivery는 `Stopped`로 끝나 실패로 세지 않는다. 일시 중지한 Goal의 delivery는 agent를 띄우지 않는다. 검증·통합은 끝까지 돈다. 채팅의 `subagents.stopSession`은 보드가 띄운 자식(카드 agent, 검증자, 해결자)을 직접 멈추지 않는다. 멈춘 자식의 알림은 "Subagent stopped by the user"라고 적는다.
- 결정: 다시 하기는 Goal 재개다. 재개는 사용자가 이어 가겠다는 동의다. 재개는 hold를 풀고 보드를 다시 보게 하고 대화를 깨운다. 마지막 run이 멈춤으로 끝났어도(`aborted`) Goal을 그 뒤에 재개했고 일시 중지가 아니면 알림과 보드 호출이 run을 연다. 멈춘 run은 이어 가지 않는다.
- 이유: 전에는 채팅 멈춤이 같은 대화의 카드 agent를 죽여 카드가 `Failed{Agent cancelled}`로 실패 사다리에 올랐고, 보드 loop는 계속 돌며 planner 호출은 hold에 막혀 보드가 소리 없이 섰다.
- Goal 일시 중지 버튼은 돌던 agent를 끝까지 둔다(줄에 선 delivery는 이제 시작하지 않는다). 채팅의 멈춤만 돌던 카드도 멈춘다.
- 비교: T3 Code의 Stop은 스레드를 붙잡고 위임한 자식 작업을 멈추며 그 완료 알림을 닫는다. Orca는 사용자 멈춤에서 orchestration mail을 예외로 두어 계속 전달한다. 이 앱은 T3 Code 쪽이다. hold(`parent_notification_holds`)는 모든 보낸 쪽에 그대로다.
- 사용자: 채팅 멈춤이 보드도 멈추는 쪽(b)을 골랐다. 재개를 이어 가겠다는 동의로 본다. (계획 068)

## 채팅 run은 작업 폴더를 바꾸기 직전에 되돌리기 지점을 찍는다 (2026-12-06)

- 계기: 사용자가 OS 샌드박스를 걷어내기로 했고(계획 070), 지키려는 것은 "작업 폴더가 망가지지 않는 것"이라고 정했다. 명령을 글로 스캔하는 것은 벽이 아니다. `pnpm test`는 일상 명령으로 통과하지만 에이전트가 그 직전에 테스트 파일이나 `package.json`의 스크립트를 고쳤을 수 있다. 그래서 작업 폴더는 망가진 뒤에 되돌릴 수 있는 것으로 지킨다. 카드는 사본(card worktree)에서 돌아 사용자 폴더가 지켜지지만, 채팅 run은 사용자 폴더에서 바로 돌고 파일을 되돌리는 기능이 없었다. T3 Code에 같은 개념(`checkpointing`)이 있다.
- 결정 1, 무엇을 찍는가: 프로젝트가 든 git 저장소의 work tree 전체다. 추적되는 파일과, 추적되지 않지만 git이 무시하지 않는 파일이 든다. git이 무시하는 파일(`.env`, `node_modules`, 빌드 산출물)은 들지 않는다.
- 결정 2, 어떻게 찍는가: 사용자의 index, HEAD, 브랜치, stash를 건드리지 않는다. 사용자 index의 복사본(`GIT_INDEX_FILE`)에서 `git add -A`와 `git write-tree`를 돌리고, `git commit-tree`로 commit을 만들어 `refs/context-agent/checkpoints/<sessionId>/<key>`가 가리키게 한다. index를 복사하는 이유는 처음부터 만든 index가 모든 파일을 다시 읽기 때문이다. commit의 작성자는 환경 변수로 고정한다. `sessionId`와 `key`는 `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`에 맞을 때만 찍는다.
- 결정 3, 언제 찍는가: 채팅 run마다 많아야 한 번, 작업 폴더를 바꿀 수 있는 첫 호출이 실행되기 직전이다. `RunHook`의 `admit`으로 만들고 hook 목록에서 gate 바로 뒤에 둔다. gate가 묻거나 막은 호출은 뒤 hook까지 오지 않으므로 실행될 호출에서만 찍힌다. 바꿀 수 있는 호출은 `write_file`, `edit_file`, `delete_file`, `write_outside_file`, `delete_outside_file`, `save_code_skill`, `run_skill`, `run_code`, `run_subagent`, `resume_subagent`, `delegate_to_agent`, 그리고 `gated`인 `run_command`다. 이 목록은 `tools/effects.ts`의 `builtinToolWorkFolder` 표에 있고, 모든 내장 도구가 줄을 가져야 타입이 통과한다. MCP 도구는 찍지 않는다.
- 결정 4, 어디에 붙이는가: 채팅 run의 hook 목록 한 곳뿐이다. 채팅이 띄운 서브에이전트는 부모의 `run_subagent` 호출에서 찍힌 지점이 덮는다. 카드는 사본에서 돈다.
- 결정 5, 찍지 못하면 일을 막지 않는다: git이 없거나, 저장소가 아니거나, 명령이 실패하거나, 30초를 넘기면 그 run은 지점 없이 진행한다. `work_checkpoint_skipped`를 이유의 태그만 붙여 warning으로 남긴다.
- 결정 6, 되돌리기: 그 대화에 도는 run이 있으면 거절한다. 먼저 지금 상태를 `before-restore-<uuid>`로 찍고, 이것이 실패하면 되돌리지 않는다. 지점에는 없고 지금은 있는 파일을 지우고, 지점과 다르거나 지금 없는 파일만 되살린다. 같은 파일은 건드리지 않는다. HEAD, 브랜치, 사용자의 index는 건드리지 않고, 결과에 지점을 찍을 때의 HEAD와 지금의 HEAD를 함께 준다.
- 결정 7, 보관: 찍을 때마다 그 대화의 ref를 새것부터 50개만 남기고 지운다.
- 결정 8, 사용자가 쓰는 길: CLI만 둔다. `context-agent memory checkpoints list <sessionId>`와 `context-agent memory checkpoints restore <sessionId> <key>`다. 기존 CLI 명령이 모두 `memory` 아래에 있어 같은 자리에 두었다. 화면은 t3code fork 쪽에서 이 서비스를 부르게 한다. 에이전트에게 되돌리기 도구를 주지 않는다.
- CLI가 run을 보는 법: CLI는 앱과 다른 프로세스라서 앱의 실행 중 run 레지스트리(`agent/live-runs.ts`)를 볼 수 없다. DB의 run 기록(`chat_runs.status = 'running'`)으로 본다. `WorkCheckpoints.restore`는 run이 도는지를 부르는 쪽에서 받는다.
- 잰 시간: 이 저장소(추적 파일 1,638개)의 사본에서 `take`가 251 ms, 208 ms, 221 ms 걸렸다(중앙값 221 ms, 2026-12-06, macOS). 사본에는 `node_modules`가 없다. 의존성이 설치된 폴더에서 `git status`는 0.03–0.05초였다.
- 버린 안, 채팅도 사본에서 돌리기: git이 추적하지 않는 `.env`와 `node_modules`가 사본에 없어서 경로를 바꿔 쓰는 일이 계속 필요하다.
- 하지 않는 것: git 저장소가 아닌 프로젝트, git이 무시하는 파일, submodule과 안쪽의 다른 저장소, 저장소 밖의 변경은 되돌리지 못한다. 에이전트가 옮긴 HEAD나 브랜치는 되돌리지 않는다. 지워진 대화의 ref는 남는다(대화마다 50개까지). HTTP API와 화면은 없다. 카드 agent가 사본 밖의 사용자 폴더를 고치는 것은 이 지점이 덮지 않는다.
- 사용자: git이 무시하는 파일을 되돌리지 못하는 것을 받아들였다(`.env` 같은 것은 자격 증명 규칙이 접근을 막고, 나머지는 대개 지워도 되는 캐시다). 브랜치를 옮기는 일은 worktree에서 한다. (계획 069)

## 반려되거나 실패한 카드는 새 대화에서 다시 시작한다 (2026-12-06)

- 계기: shadcn→ui-sdk Goal(`ae92f007`)의 sheet 카드가 24번 시도되는 동안 모두 같은 카드 에이전트 대화(메시지 4,700여 개)를 이어 썼다. 시도 8부터 23까지 에이전트는 코드를 한 줄도 고치지 않고 "진행 메모가 디스크와 맞다, 아직 안 끝났다"라고만 답하고 끝냈고, 검증자는 매번 "고친 것이 없다"며 반려했다. 진행 메모는 요청 맨 끝에 별도 user 메시지로 붙고 "Keep them current with update_memo."로 끝난다(`memory/progress-memo.ts`). 그래서 모델(`vllm/GLM-5.3-Flash`)이 새 지시보다 이 마지막 메시지에 답했다. 대화가 길어 앞부분이 압축으로 빠질수록 끝까지 남는 메모의 비중이 커졌다. 시도 1–6은 같은 대화에서 컨텍스트 한도를 넘겨 실패했다.
- 결정: 카드 시도가 실패하거나 검증자가 반려하면(`failCard`에서 끊김이 아닌 실패) 카드의 generation을 올린다. 다음 시도는 새 대화(`card-<id>-g<n>`)에서 시작하고, 진행 메모도 새로 시작한다. 이전 작업은 worktree의 파일과 git 이력에 남아 있고, 반려 사유는 지금처럼 "Since your last run" 메모로 전한다. 첫 메시지는 이전 대화가 보이지 않으니 파일과 git 이력을 읽으라고 말한다.
- 그대로 둔 것: 바깥 원인(공급자 장애, 재시작)으로 끊긴 run은 같은 대화에서 이어 간다("끊긴 실행은 사람에게 묻지 않고 이어 간다"). 사용자 변경 요청의 `Apply`와 Goal 브랜치 충돌을 카드에서 푸는 시도도 같은 대화에서 이어 간다. 새 generation은 이전 generation이 끊긴 도구 호출을 지금처럼 물려받는다.
- 버린 안: 진행 메모를 새 지시 앞에 두는 것. 증상은 직접 막지만 같은 대화가 끝없이 길어지는 문제와 컨텍스트 한도 실패는 남는다.
- 사용자: 메모 위치를 고치는 안과 새 대화에서 다시 시작하는 안 가운데 새 대화 쪽을 골랐다.

## 대화마다 권한 모드를 둔다 (2026-12-06)

- 계기: t3code는 권한 모드를 thread마다 둔다. 우리는 프로젝트마다 하나였다. 기본 화면을 t3code fork로 하면서 개념이 겹치면 t3code를 따르기로 했다(`docs/t3code-front-design.md`).
- 결정: 대화(session)가 자기 권한 모드를 가질 수 있다(`sessions.permission_mode`). 비어 있으면 지금처럼 프로젝트의 모드를 따른다. run은 시작할 때 대화의 모드를 읽고, 없으면 프로젝트의 모드를 읽는다(`sessions/contracts.ts`의 `projectUnder`).
- Goal의 card, 검증자, 충돌 해결자, card 승인, Plan 승인은 그 Goal을 시작한 대화의 모드를 따른다. card 승인은 보드가 볼 때마다 다시 읽으므로 실행 중에 모드를 바꾸면 다음부터 바뀐 모드로 승인한다.
- 서브에이전트의 대화는 부모의 모드를 물려받아 시작한다.
- 바꾸는 길: `POST /api/sessions/:session/permission-mode`(null이면 다시 프로젝트를 따른다), 대화를 만들 때의 `permissionMode`, 그리고 ACP의 `session/set_mode`.
- 프로젝트의 모드와 그것을 고르는 화면은 그대로 둔다. 대화가 모드를 갖지 않을 때의 기본값이다.
- 코드 스킬의 승인 기록(`shell_skill_approvals`)은 지금처럼 프로젝트 단위다.

## 파일 수정도 묻는 권한 모드 `supervised`를 더한다 (2026-12-06)

- 계기: t3code의 Supervised는 명령과 파일 변경을 모두 묻는다. 우리 `ask`는 프로젝트 안 파일 수정을 묻지 않아서 t3code의 Auto-accept edits에 해당하고, Supervised에 해당하는 모드가 없었다. t3code는 provider가 지원하지 않는 모드를 Supervised로 내리므로 이 모드가 없으면 대응이 어긋난다.
- 결정: 모드 `supervised`를 더한다. `ask`가 묻는 것을 모두 묻고, 프로젝트 안의 `write_file`, `edit_file`, `delete_file`도 호출마다 묻는다. 그 도구들을 부르는 `run_code` 프로그램, 프로젝트 안에 떨어지는 `write_outside_file`과 `delete_outside_file`도 묻는다.
- 대응: Supervised = `supervised`, Auto-accept edits = `ask`, Auto = `auto`, Full access = `full`.
- `supervised`는 대화만 가질 수 있다. 프로젝트의 모드는 `ask`, `auto`, `full` 셋 그대로다(`ProjectPermissionMode`). 프로젝트 표의 CHECK를 넓히려면 표를 다시 만들어야 하고, 프로젝트 기본값으로 쓸 일이 아직 없다.
- 묻는 방법: 파일 도구에는 화면이 아는 정적 승인 정의가 없으므로 MCP 호출처럼 게이트가 사용자에게 묻는다(`permission_review`). 서브에이전트와 card의 파일 수정은 다른 게이트 호출처럼 부모 대화로 전달되어 묻는다.
- 그대로 둔 것: 읽기만 하는 명령(`run_command`의 `access: "read"`)은 `supervised`에서도 묻지 않는다. 바꿀 수 없는 샌드박스에서 돌고, t3code 문서도 Supervised에서 읽기 동작 일부는 그대로 진행한다고 적는다. Plan과 card는 `ask`처럼 사용자가 승인한다.
- `supervised`인 Goal의 card는 파일을 고칠 때마다 사용자에게 묻는다. 느리지만 이 모드의 뜻 그대로다.

## 대화를 만들 때 모델과 권한 모드를 같이 받는다 (2026-12-06)

- 계기: ACP 브리지는 대화를 먼저 만들고 모델을 따로 적용했다. t3code fork에서 모델 적용이 거절되면 t3code가 세션 열기를 다시 시도했고, 시도마다 빈 대화가 하나씩 남았다(한 번에 10개).
- 결정: `POST /api/sessions`가 `model`과 `permissionMode`를 같이 받는다. 모델은 대화를 만들기 전에 검사하고, 쓸 수 없으면 아무것도 만들지 않고 거절한다. 브리지는 `_meta["context-agent"]`의 제목, 모델, 모드를 이 한 번의 호출로 넘긴다.
- 바뀐 것: 전에는 브리지가 거절된 모델을 로그만 남기고 앱의 모델로 대화를 열었다. 이제 `session/new`가 실패한다. 다른 모델로 조용히 열리는 것보다 거절이 보이는 쪽이 맞다고 봤다.

## 호스트 명령은 샌드박스 없이 돌리고 스캔으로 가른다 (2026-12-06)

- 사용자가 정한 것 (2026-12-06):
  1. 샌드박스를 걷어낸다. 지키려는 것은 작업 폴더다. 홈 폴더, 로그인 정보, 외부 전송은 OS 차원에서 막지 않는다.
  2. 명령은 실행 전에 글을 스캔해 가른다.
  3. `git status` 같은 읽기 성격의 명령은 `ask` 모드에서도 묻지 않는다.
- 계기, 샌드박스의 비용: 실행마다 worker thread, 전용 `TMPDIR`, unix 소켓 프록시가 떴다. 겹친 샌드박스 안에서는 프록시 소켓을 열지 못해 초기화가 실패했다. 런타임(`@anthropic-ai/sandbox-runtime`)이 연구 미리보기 `0.0.79`에 고정돼 있었고 Windows에서 쓰지 못했다. `gh`, `docker`, ssh 기반 git이 실패했고, 카드 agent가 `.git`에 쓰지 못했다. 읽기 차단은 목록 방식이라 목록에 없는 비밀은 읽혔고, 허용한 호스트로의 업로드는 막지 못했다.
- 결정 1, 입력: `run_command`는 `script`, `workdir`, `timeoutSeconds`, `yieldMs`, `reason`만 받는다. `access`와 `network`를 없앴다. 옛 대화의 습관으로 모델이 두 인자를 보내도 호출은 돈다(남는 인자는 버린다).
- 결정 2, 읽기만 하는 스크립트는 어느 권한 모드에서든 묻지 않고 돈다. 순수 함수 `looksOnly(script)`(`shell/read-only.ts`)가 true이면 `run_command`의 plan이 `Ungated`를 준다. 그 밖의 스크립트는 전의 쓰기 접근과 같은 길이다(`ask`는 사용자, `auto`는 빠른 경로와 모델 검토, `full`은 바로). 이 판단은 `tools/approved.ts`의 `runsUnasked(project, script)` 한 곳에 있다. 명령마다 묻는 모드를 만들 때 여기서 정한다.
- 결정 3, `looksOnly`는 허용 목록이고 모르면 false다. 셸을 다 해석하지 않는다. false는 "위험하다"가 아니라 "승인 길로 간다"는 뜻이다. POSIX sh를 전제하므로 Windows에서는 쓰지 않고, 그곳의 모든 `run_command`는 승인 길로 간다.
- 결정 4, 실행은 `runCommand`로 바로 한다. worker, 전용 `TMPDIR`, 위반 보고가 없다. 작업 폴더 결정, 환경 변수 거르기, 시간 제한, 출력 자르기, 백그라운드 전환은 그대로다.
- 결정 5, 스킬의 호스트 목록을 없앴다. `save_code_skill`의 sh 프로그램은 `script`만 받는다. 이미 저장된 스크립트의 첫 줄 `# run_skill network: …`는 sh의 주석이라 그대로 두고, 승인 해시도 그대로 맞는다. DB는 바꾸지 않았다.
- 결정 6, 인자를 명령으로 실행하는 sh 스킬은 저장도 실행도 하지 않는다(`runs_arguments`). 한 번의 승인이 모든 명령의 승인이 되기 때문이다. 순수 함수 `runsArguments(script)`가 판정하고, 이것도 허용 목록이다. `$`나 백틱이 든 낱말은 글자 그대로의 `--` 뒤, 아무것도 실행하지 않는 셸 낱말(`echo`, `printf`, `[`, `test`, `cd` 등)의 인자, 대입의 오른쪽, `node`·`python`의 스크립트 경로 뒤에서만 허용한다. `vp check "$@"`처럼 `--` 없이 넘기는 것도 거절한다(값이 옵션이 될 수 있다). 실행 때의 거절은 `full` 모드에서도 한다. 사용자: "그런 건 없는 게 맞다. 그런 커맨드가 필요했던 이유는 코드를 과하게 skill로 만든 경우다." 옵션이 될 수 있는 인자를 넘기는 스크립트를 두고는 "저것도 거절하는 게 맞는 것 같다."
- 결정 7, 지금 저장하면 거절될 sh 스킬은 시작 때 지운다. 읽기만 하는 스크립트의 저장을 `only_looks`로 거절한다(`run_command`가 묻지 않고 돌리므로 스킬이 더하는 것이 없다). `CodeSkills`의 layer가 만들어질 때 한 번, 한 transaction으로 `promoted_skills`와 대화가 저장한 후보 가운데 `runs_arguments`, `only_looks`, `builtin_overlap`, `project_command`에 걸리는 sh 스킬을 지운다. 지우기 전에 이름, 표, 이유, 파일을 앱 저장소 폴더의 `removed-skills/<시각>.json`에 적고, 적지 못하면 지우지 않는다. 지운 이름은 `argument_running_skills_removed` 로그에 남는다. 실패하면 로그만 남기고 앱은 뜬다. 사용자 폴더의 사본(`.agents/skills/<name>`)과 `shell_skill_approvals`는 건드리지 않는다. 실행 때의 거절은 `runs_arguments`에만 있다. 사용자: "걍 목록에서 지워버리죠", "셸 실행을 아예 압수했을 때 만들어진 스킬들이 많아서 지우는 게 맞을 수도 있다."
  - `project_command`는 저장과 같은 조건으로 본다. 권한 모드가 `ask`인 프로젝트에서는 저장이 이 거절을 하지 않으므로 정리도 하지 않는다.
  - 정리는 프로젝트 명령 목록을 읽어야 해서 `AgentSkills`가 아니라 `CodeSkills`의 layer에 두었다. 사용자 폴더에서 찾은 후보(`outside`, `edited`)는 폴더를 다시 읽으면 돌아오므로 지우지 않는다.
- 결정 8, 카드에서 바꿀 수 없는 사용자 폴더 경로를 적은 스크립트는 거절한다(`user_folder_path`). 전에는 경고만 붙이고 돌렸고 쓰기는 샌드박스가 막았다.
- 결정 9, 검토자의 빠른 경로는 넓히지 않고 좁혔다. `network` 검사를 지웠다. 빠른 경로가 안전했던 전제("호스트가 없을 때만 빠른 경로를 타므로 어차피 네트워크가 막힌다")가 사라졌으므로, 줄에 `&&`가 아닌 `&`, `>`, `<`, `(`, `)`가 있으면 모델 검토로 넘긴다. `exec`를 일상 명령에서 뺐고, `git branch`는 목록을 보는 인자만 있을 때 일상 명령이다.
- 결정 10, "보드가 띄운 run"은 표시로 가린다. `ToolFence.boardRun`을 `kanban/worktree.ts`의 `cardToolProject`가 준다(카드 agent, 검증자, 충돌 해결자가 모두 이 길로 project를 받는다). 사본에서 돈다는 사실(`userRoot`)로 가리지 않는 이유는, t3code 연동에서 worktree thread의 채팅 run도 사본에서 돌게 되는데 그 run은 사용자가 그 폴더에서 commit하려고 연 것이기 때문이다. `userRoot`는 경로 바꿔 쓰기에만 쓴다. 되돌리기 지점의 hook(`checkpoints/work-checkpoints.ts`의 `hookFor`)도 이 표시로 건다. 순차 모드 카드는 fence가 없어 표시도 없다.
- 결정 11, 보드가 띄운 run에서는 스크립트가 적은 경로를 실행 전에 풀어 보고, 자기 폴더 밖으로 나가면 거절한다(`outside_card_folder`). 순수 함수 `pathsLeaving(script, { cwd, roots, home })`가 `cd` 단계를 따라 가상의 작업 폴더를 옮기며 글로만 푼다. `roots`는 run의 폴더와 임시 폴더들이다. 읽기만 하는 스크립트와 채팅 run에는 적용하지 않는다. 벽이 아니라 실수를 잡는 장치다.
- 결정 12, 보드가 띄운 run에서는 git 상태를 바꾸는 명령을 거절한다(`git_state`). 전에는 샌드박스가 `.git` 쓰기를 막았다. 스크립트의 어느 단계든 프로그램이 `git`이고 그 단계가 `looksOnly`의 git 규칙에 맞지 않으면 실행하지 않는다. owner가 commit하는 동작은 그대로다.
- 결정 13, ACP로 나가는 승인 요청이 무엇을 왜 묻는지 보인다. `acp/agent-bridge.ts`의 `askEditor`가 `toolCall.content`에 스크립트 본문, "사용자 권한으로 실행되며, 프로젝트 밖의 파일과 네트워크에도 닿을 수 있습니다.", 권한 검토가 물은 것이면 "묻는 이유: …"를 싣는다. 웹 승인 창도 같은 안내를 보인다.
- 권한 모드의 뜻은 그대로다. `full`은 검토 없이 돈다. 경로, 자격 증명, `.git`에 대한 파일 도구의 규칙은 어느 모드에서도 풀리지 않는다.
- 읽기 판정 규칙의 요약 (`looksOnly`):
  - 스크립트 어디에든 `$`, 백틱, 역슬래시, `(`, `)`, `{`, `}`, `<`, glob 글자(`*`, `?`, `[`), 쓰는 `>`(낱말 `2>/dev/null`, `>/dev/null`, `2>&1`은 뺀다), `&&`가 아닌 `&`가 있으면 false다. 따옴표 안이어도 false다.
  - 줄바꿈, `;`, `&&`, `||`로 단계를 나누고 `|`로 조각을 나눈다. 모든 조각이 표에 있어야 true다. 따옴표가 닫히지 않으면 false다.
  - 조각에 자격 증명 이름의 경로(`isCredentialPath`)가 있거나, 인자가 `/`나 `~`로 시작하거나 `..` 마디를 가지면 false다(`/dev/null`은 뺀다). 첫 낱말이 `NAME=value`이거나 `/`를 가지면 false다.
  - 표: 준비 단계(`cd`, `true`, `:`, `exit`, `echo`, `printf`, `set -…`), 버전 확인, `which`·`type`·`command -v`, 환경 보기(`pwd`, `whoami`, `id`, `uname`, `hostname`, `date`), 글 거르기와 파일 들여다보기(`wc`, `head`, `tail`, `cut`, `tr`, `cat`, `ls`, `jq`, `sort`, `uniq`, `tree`, `grep`, `rg` 등, 파일에 쓰거나 다른 프로그램을 띄우거나 재귀·숨은 파일을 켜는 인자는 뺀다), 읽기 git 하위 명령(`status`, `diff`, `log`, `show`, `blame`, `rev-parse`, `ls-files`, `grep` 등과 목록을 보는 `branch`, `tag`, `remote`, `stash list`, `worktree list`, `reflog`).
  - 패키지 관리자(`npm`, `pnpm`, `yarn`, `bun`, `corepack`)는 버전 확인과 목록 보기도 표에 두지 않는다. 저장소의 설정 파일(`yarnPath`, plugin, `.pnpmfile.cjs`)이 코드를 돌리기 때문이다.
  - `git`은 하위 명령 앞에 옵션(`-c`, `-C`, `--git-dir` 등)이 오면 false다. `--no-pager` 하나는 건너뛴다. `--output`, `--ext-diff`, `grep -O`는 false다.
  - 계획에 더한 것: `diff -r`·`--recursive`, git의 `--no-index`·`--untracked`·`--no-exclude-standard`도 false다. `grep -r`을 막은 것과 같은 이유다. 폴더를 재귀로 읽으면 이름으로는 가릴 수 없는 파일의 내용이 나온다.
- 이 판정이 보장하지 않는 것: 저장소의 git 설정이 정한 프로그램(`core.fsmonitor`, diff driver)은 읽기 git 명령에서도 돈다. 파일 도구는 `.git` 안을 쓰지 못하지만 승인된 명령은 쓸 수 있다. `PATH`에 있는 이름이 무엇을 가리키는지는 보지 않는다.
- 남는 한계:
  - 승인되거나 읽기로 판정된 스크립트는 사용자 권한 그대로 돈다. 홈 폴더, 로그인 정보, 네트워크를 OS가 막지 않는다.
  - 보드가 띄운 run의 스크립트가 자기 폴더를 벗어나는 것은 글에 적힌 경로만 잡는다. `$`로 만든 경로나 프로그램이 스스로 고르는 경로로 사용자 폴더를 고치는 것은 막지 못한다. 임시 폴더는 run의 폴더로 친다. 되돌리기 지점은 채팅 run만 찍는다.
  - 스캔은 명령의 글만 본다. `pnpm test`가 부르는 파일을 에이전트가 고쳤을 수 있다.
  - git 거절은 스크립트에 적힌 `git` 단계만 본다. 프로젝트의 스크립트나 도구가 안에서 부르는 git은 보지 못한다.
  - 순차 모드의 카드(worktree를 쓸 수 없는 프로젝트)는 사용자 폴더에서 바로 돈다. 샌드박스도 되돌리기 지점도 `boardRun` 표시도 없다. 그 카드의 명령은 사용자 폴더를 바로 바꾼다.
  - `looksOnly`는 Windows에서 쓰지 않는다. 그곳의 모든 `run_command`는 승인 길로 간다.
- 검토하고 버린 안:
  - 네트워크 프록시만 떼고 고정 규칙을 남기기: 사용자가 보호 대상을 작업 폴더로 정해 버렸다.
  - 컨테이너나 VM: 안이 Linux라 macOS의 툴체인과 맞지 않는다.
  - 채팅을 사본에서 돌리기: "채팅 run은 작업 폴더를 바꾸기 직전에 되돌리기 지점을 찍는다 (2026-12-06)"의 버린 안을 본다.
- 대체하는 결정: "셸 스킬 샌드박스 (#22, 2026-10-14)" 전체, "호스트 명령은 접근 수준을 정해 `run_command`로 실행한다 (2026-11-14)"의 접근 수준과 샌드박스 부분. (계획 070)

## 대화가 저장소의 worktree에서 돈다 (2026-12-06)

- 계기: t3code의 thread는 프로젝트 저장소의 git worktree(다른 폴더, 다른 브랜치)에서 열릴 수 있다. 엔진은 그것을 몰랐다. 채팅 run의 도구는 늘 프로젝트 폴더(주 checkout)에서 돌았다. Goal의 보드는 프로젝트 폴더의 HEAD에서 시작해 거기 checkout된 브랜치로 merge했다. 저장소를 가리는 값이 `git rev-parse --show-toplevel`이라 worktree에서는 그 worktree 폴더가 나왔고, 같은 저장소의 worktree끼리 merge 잠금과 접근 금지 목록이 따로 놀았다(`docs/t3code-front-design.md` "확인된 제약").
- 결정 1, 대화를 worktree에서 만들 수 있다. `CreateSession`이 `worktreePath`(절대 경로)를 받는다. `Sessions.create`가 git에 물어 확인한다(`imports/checkouts.ts`의 `Checkouts.projectCheckout`). 그 폴더와 프로젝트 폴더가 같은 저장소 공통 폴더(`git rev-parse --git-common-dir`)를 답하고, 그 폴더가 그 checkout 안에서 프로젝트가 놓인 자리일 때만 받는다. 받으면 실제 경로와 거기 checkout된 브랜치(`git symbolic-ref --quiet --short HEAD`, 없으면 null)를 세션에 적는다. 프로젝트 폴더 자신이면 null로 적는다. 그 밖의 폴더(없는 폴더, 다른 저장소, 저장소 안의 다른 자리)는 `SessionFolderRejected`로 실패하고, API는 422 `worktree_rejected`로 답한다. 열은 이미 있어서(`worktree_path`, `branch`) DB는 바꾸지 않았다.
- 결정 2, 대화의 run은 그 폴더에서 돈다. `projectUnder`가 권한 모드에 더해 `root`도 대화의 폴더로 바꾼다. 프로젝트의 id와 이름은 그대로다. 파일 도구, `run_command`의 작업 폴더, AGENTS.md·skill·`.mcp.json`·작업 규칙 파일 찾기, 되돌리기 지점이 모두 그 `root`를 읽으므로 따로 고치지 않았다. 서브에이전트는 부모의 프로젝트 값을 그대로 받아 같은 폴더에서 돈다. 이 run은 카드가 아니다. `ToolFence.boardRun`을 주지 않으므로 그 폴더에서 commit할 수 있고 되돌리기 지점도 찍힌다.
- 결정 3, 대화의 폴더가 디스크에서 사라졌으면 프로젝트 폴더에서 돈다(`sessions/run-project.ts`의 `runFolder`). 에디터가 thread의 worktree를 지워도 대화는 남고, 다음 run이 모든 경로에서 실패하는 것보다 낫다. CLI의 지점 나열과 되돌리기(`cli/checkpoints.ts`)도 같은 함수로 폴더를 정한다.
- 결정 4, Goal은 대화의 폴더에서 시작하고 그 브랜치로 merge한다. 보드를 시작할 때 대화의 폴더를 Goal의 `projectRoot`로 적는다. Goal 브랜치는 그 폴더의 HEAD에서 시작하고, 대상 브랜치는 거기 checkout된 브랜치다. 그 뒤의 merge queue, PR 만들기, 대상 바꾸기, 정리는 이미 Goal의 `projectRoot`를 읽는다. 카드의 사본이 대신하는 사용자 폴더(`userRoot`)도 대화의 폴더다.
- 결정 5, 저장소 하나에 잠금 한 벌. 대상 브랜치의 잠금(`advanceTarget`, merge queue의 `runFor`)과 "같은 저장소의 다른 Goal" 비교(`announceMerge`, `crossGoalOverlap`)를 폴더 글자가 아니라 저장소 공통 폴더의 실제 경로로 한다. `CardWorktrees.repositoryKey`가 그 값을 준다. git이 답하지 못하는 폴더(순차 모드)는 폴더 자신이 값이다. 답은 폴더별로 메모리에 기억한다. 보드가 볼 때마다 묻기 때문이다.
- 결정 6, 카드는 저장소의 어느 checkout에도 쓰지 못한다. `deniedRoots`에 Goal의 폴더와 worktrees base에 더해 `git worktree list`가 주는 다른 checkout을 모두 넣는다. 주 checkout과 다른 thread의 worktree가 든다. base 아래의 worktree(카드 자신의 것, Goal 단위 checkout)는 base가 이미 덮으므로 넣지 않고, 금지 목록은 run 자신의 폴더에는 적용되지 않는다.
- 그대로 둔 것:
  - 옮겨 온 대화(`importedFrom`이 있는 것)의 `worktreePath`는 다른 도구가 돌았던 곳의 기록이고, 적힐 때 확인된 것이 아니다. 그래서 run이 시작할 때마다 새 대화를 만들 때와 같은 검사로 git에 묻는다. 프로젝트 저장소의 다른 checkout에서 프로젝트가 있는 자리가 맞으면 그 폴더에서 돌고, 아니면(지워졌거나, 다른 저장소거나, 하위 폴더 프로젝트인데 worktree의 꼭대기가 적혀 있으면) 프로젝트 폴더에서 돈다. 사용자 결정(2026-12-06): t3code의 시작 화면 가져오기와 같게 한다. t3code는 가져온 대화를 그것이 돌던 worktree에서 이어 간다. 처음에는 확인되지 않은 기록이라 쓰지 않기로 했었다.
  - MCP 서버와 외부 에이전트의 연결은 프로젝트 id로 묶여 있다. 주 checkout의 대화와 worktree의 대화가 같은 연결을 쓰고, stdio 서버의 작업 폴더는 먼저 연 쪽의 폴더다. 카드도 전부터 그랬다.
  - 카드의 작업 규칙(`cardRules`)은 프로젝트 폴더의 `.agents/workflow-rules.json`을 읽는다. 채팅 run은 대화의 폴더의 것을 읽는다.
  - ACP 브리지는 고치지 않았다. 브리지가 thread의 폴더를 `worktreePath`로 넘기는 일이 남았다.
  - Goal의 `projectRoot`는 보드를 시작할 때의 값이다. 그 폴더가 나중에 지워지면 git을 돌릴 곳이 없어 그 Goal의 merge와 정리는 실패한다. 정리(`workspace-janitor.ts`의 sweep)는 그런 폴더 하나 때문에 전체가 멈추지 않게 그 폴더만 건너뛴다.
- 버린 안:
  - 저장소 값을 Goal을 등록할 때 DB에 적기: 열을 더하는 마이그레이션이 필요하다. 값은 폴더에서 언제든 다시 구할 수 있고 git 호출 한 번이라, 메모리에 기억하는 것으로 충분했다.
  - worktree마다 프로젝트를 따로 등록하기: 기억, 설정, 신뢰한 MCP 서버가 worktree마다 갈린다. worktree 폴더는 그 저장소의 프로젝트로 본다는 앞의 결정과도 어긋난다.
  - worktree의 꼭대기를 받아 프로젝트의 하위 경로를 붙이기: 받은 폴더와 run의 폴더가 달라진다. 에디터가 프로젝트의 자리를 넘기게 하고, 다른 자리는 거절한다.
  - 폴더가 사라진 대화의 run을 실패시키기: 사용자가 worktree를 정리한 뒤 대화를 이어 갈 수 없게 된다.

## 에디터가 넘긴 MCP 서버를 그 대화에만 붙인다 (2026-12-06)

- 계기: t3code는 thread를 열 때 ACP `session/new`와 `session/load`의 `mcpServers`로 MCP 서버를 넘긴다. 하나는 t3code 자신의 도구(`t3-code`, 미리보기와 thread 조작 같은 것)이고, 나머지는 사용자가 t3code에 적어 둔 stdio 서버다. 엔진은 이것을 버렸다. 그래서 t3code에서 연 대화의 모델은 t3code의 도구를 하나도 쓰지 못했다(`docs/t3code-front-design.md` "능력 호환"의 "받은 MCP 서버").
- 결정(사용자): 에디터가 넘긴 서버를 그 대화에만 붙인다. 그 대화의 채팅 run, 서브에이전트, 그 대화 Goal의 카드 에이전트·검증자·충돌 해결자가 그 서버의 도구를 모두 받는다. 프로젝트마다 하는 신뢰 확인은 하지 않는다. 사용자가 에디터에서 이미 고른 서버이고, 그 대화 밖으로 나가지 않기 때문이다.
- 뒤집는 결정, 에디터가 넘긴 서버에 한해서만:
  - "ACP: 에디터가 이 에이전트를 부를 때 (2026-09-15)"의 "에디터가 `session/new`에 넘기는 MCP 서버는 쓰지 않는다. 앱에서 신뢰한 MCP 설정만 적용된다." → 쓴다.
  - "MCP 서버 (2026-09-15)"의 "사용자가 설정 화면에서 '신뢰하고 시작'을 눌러야 시작한다." → 에디터가 넘긴 서버는 신뢰 확인 없이, 그 대화의 run이 처음 쓸 때 시작한다. 설정 파일의 서버는 전과 같이 신뢰해야 시작한다.
  - "카드 에이전트와 검증자는 읽기 전용 MCP 도구를 받는다 (2026-11-11)" → 에디터가 넘긴 서버는 카드도 모든 도구를 받는다. 프로젝트 설정의 서버는 전과 같이 읽기 전용 도구만 받는다.
- 결정 1, 메모리에만 둔다(`mcp/editor-servers.ts`의 `EditorMcpServers`). 디스크에 쓰지 않고, 앱을 다시 켜면 사라진다. `t3-code` 항목의 `env`에는 thread마다 새로 만드는 짧은 토큰이 들어 있다. 에디터는 ACP 세션을 놓거나 thread를 보관·삭제하거나 다시 시작할 때 그 토큰을 버리고, 다음 `session/load`에 새 토큰을 넣는다. 저장해 둔 값은 쓸 수 없고 디스크에 남은 비밀일 뿐이다.
- 결정 2, 받을 때마다 통째로 바꾼다. 브리지가 `session/new`에서 대화를 만든 직후와 모든 `session/load`에서 목록을 앱에 넘긴다(`POST /api/sessions/:session/mcp-servers`). 이미 열어 둔 대화의 `session/load`도 넘긴다. 빈 목록은 지운다. 사라지거나 값이 바뀐 서버는 프로세스를 끝내고, 그대로인 서버는 연결을 그대로 쓴다. 넘기지 못하면 로그에 실패 이름만 남기고 대화는 연다. 그 대화는 에디터의 도구 없이 돈다.
- 결정 3, 에디터 연결이 끊기면 그 브리지가 연 대화의 목록을 지운다. 에디터가 곧 토큰을 버리기 때문이다. 앱에 닿지 못하면 그냥 둔다.
- 결정 4, 값을 적힌 그대로 쓴다. 설정 파일의 `${NAME}` 채우기를 하지 않는다. 에디터가 넘긴 글자에 앱의 환경 변수를 채워 주면, 에디터가 보낸 서버가 앱의 환경을 읽게 된다. OAuth 로그인도 하지 않는다. stdio 서버는 그 대화의 run이 도는 폴더에서 시작하고, 환경 변수는 SDK 기본값과 에디터가 적은 것만 받는다.
- 결정 5, 이름이 설정 파일의 서버와 같으면 설정 파일의 서버가 이긴다. 그 서버를 신뢰했든 안 했든 에디터의 서버를 뺀다. 도구 이름 `mcp_<서버>__<도구>`가 두 서버를 가리키는 일이 없고, 신뢰를 주거나 거둘 때 같은 이름이 가리키는 서버가 바뀌지도 않는다.
- 결정 6, 이름 규칙은 설정 파일보다 넓다. `[A-Za-z0-9_-]` 1~49자를 받는다(설정 파일은 32자). 49자는 `mcp_<서버>__`가 잘린 도구 이름의 앞 55자 안에 다 들어가는 길이다. 맞지 않는 이름의 서버와, 목록에서 이름이 겹치는 뒤쪽 서버는 뺀다. 나머지 서버는 그대로 쓴다. 시작하지 못한 서버도 빠질 뿐 run은 계속한다.
- 결정 7, 값을 보이지 않는다. API는 받은 서버의 이름과 전송 방식(`stdio`/`http`)만 답한다. 시작에 실패한 까닭의 글은 버린다. 설정 파일의 서버는 그 글을 `SecretRedactor`로 가려서 남기지만, 에디터의 토큰은 모양으로 알아볼 수 없어 가릴 수 없고, 실패 글에는 명령줄이나 URL이 들어갈 수 있다. 요청 본문이 모양에 맞지 않으면 본문 없는 400으로 답한다.
- 결정 8, 호출 승인은 다른 MCP 도구와 같다. `ask`와 `supervised`는 호출마다 묻고, `auto`는 분류 모델이 판정하고, `full`은 묻지 않는다. 신뢰 확인만 없앴고 호출 승인은 그대로다.
- 결정 9, 카드가 받는 에디터의 서버는 카드의 worktree가 아니라 Goal 대화의 폴더에서 돈다. 채팅 run과 같은 연결을 쓴다. 카드와 검증자의 시스템 프롬프트의 안내를 "프로젝트의 메인 폴더나 Goal 대화의 폴더에서 돈다"로 고쳤다. MCP 지침의 첫 줄도 "사용자가 설정하고 신뢰한 서버, 또는 사용자의 에디터가 이 대화에 붙인 서버"로 고쳤다.
- 결정 10, 브리지가 앱을 띄울 때 에디터의 thread 값을 넘기지 않는다(`acp/app-launch.ts`의 `appEnvironment`). 에디터는 브리지의 환경에도 같은 토큰을 넣는다(`T3_ACP_MCP_AUTHORIZATION`, `T3_ACP_MCP_ENDPOINT` 등). 앱은 모든 대화를 맡고 그 thread보다 오래 산다. `T3CODE_THREAD_ID`와 `T3_ACP_MCP_`로 시작하는 이름만 빼고 나머지 환경은 그대로 넘긴다. 처음에는 다섯 이름을 적어 두었는데, t3code가 `T3_ACP_MCP_ENTRYPOINT`와 `T3_ACP_MCP_CALL`도 넣는 것을 보고 앞부분으로 고쳤다. 앞으로 t3code가 이 이름을 더해도 따로 고칠 필요가 없다.
- 그대로 둔 것:
  - 브리지는 `mcpCapabilities`를 알리지 않는다. 에디터는 stdio 서버만 넘긴다. 앱의 API와 엔진은 Streamable HTTP 항목도 받지만, 브리지는 SSE와 ACP 전송 항목을 버린다.
  - 외부 ACP 에이전트에는 전과 같이 `mcpServers: []`를 넘긴다.
  - report 세션은 전과 같이 MCP를 연결하지 않는다.
  - 설정 화면에는 에디터의 서버가 나오지 않는다. 연결 상태와 도구 힌트(`mcp_tool_hints`)도 없다. 서버가 붙인 표시만 도구 설명에 붙는다.
  - 앱의 HTTP API에는 인증이 없다(`docs/t3code-front-design.md` "확인된 제약"). 이 컴퓨터에서 앱에 닿는 프로세스는 이 API로 명령을 띄우게 할 수 있다. 같은 프로세스가 이미 `full` 모드 대화를 만들어 명령을 돌릴 수 있으므로 넓어진 것은 없다. 브라우저의 다른 사이트 요청은 다른 세션 API와 같이 `SameSite` 검사가 막는다.
  - 같은 대화를 에디터 연결 둘이 열었으면, 한쪽이 끊길 때 다른 쪽이 붙인 서버도 지워진다. 그 연결이 `session/load`를 다시 보내면 돌아온다.
  - 보관하거나 지운 대화의 목록은 따로 지우지 않는다. 브리지가 끊길 때 지워지고, 남아도 메모리의 값일 뿐이며 앱을 끄면 사라진다.
- 버린 안:
  - DB나 파일에 저장하기: 위의 결정 1.
  - 프로젝트의 서버로 등록하고 신뢰를 묻기: thread마다 토큰이 바뀌어 지문이 매번 달라진다. 열 때마다 신뢰를 다시 눌러야 한다.
  - 프로젝트의 모든 대화에 붙이기: 다른 thread의 토큰으로 그 thread를 조작하는 도구가 다른 대화에 보인다.
  - 카드에는 읽기 전용 도구만 주기: t3code의 도구는 미리보기를 열거나 화면을 조작하는 것이라 읽기 전용 표시가 없다. 카드가 쓰지 못한다.
  - 이름이 같으면 에디터의 서버가 이기게 하기: 에디터가 넘긴 값이 사용자가 신뢰한 설정을 말없이 가린다.

## t3code 보드 패널(4단계)의 동작을 정한다 (2026-12-06)

결정 (사용자, 2026-12-06): t3code 포크에 보드 패널과 card 에이전트 메뉴를 만들면서 아래처럼 동작한다. 계획은 `docs/t3code-front-design.md`의 4단계를 따른다.

1. **끝난 card 에이전트에게 보낸 글은 그 에이전트를 다시 깨운다.** Claude Code, Codex, 엔진의 `resume_subagent`처럼 이전 대화째로 이어 간다.
   - card 실행 에이전트: 그 card를 다시 열고, 다음 시도가 그 에이전트의 대화를 이어 받아 보낸 글부터 시작한다. 결과는 평소처럼 검증을 거쳐 merge된다.
   - 이미 merge된 card: 다시 열지 않고 Goal의 계획자에게 글을 넘긴다. 계획자가 고칠 일이면 새 card를 만든다.
   - 검증·병합 에이전트: 끝난 뒤에는 보내기를 막는다. 판정을 다시 받으려면 card를 다시 연다.
   - 실행 중인 에이전트에게 보낸 글은 다음 도구 호출 경계에서 읽힌다.
2. **메뉴에는 보드의 에이전트를 모두 보인다.** 실행·검증·병합 에이전트에 역할을 붙이고 card 실행 에이전트를 먼저 둔다. 실행 중인 것과 끝난 것을 나눈다.
3. **t3code의 자동 정리는 목록만 정리한다.** 활동이 없어서나 PR merge로 thread가 자동 정리되어도 Goal은 멈추지 않고 엔진 대화도 보관하지 않는다. Goal이 사용자를 기다리게 되면(판단 요청, 승인, 끝남, 실패) 그 thread를 정리에서 다시 꺼내고 알린다. 사용자가 직접 정리하거나 보관하면 "Goal도 중지됩니다"를 알린 뒤 Goal을 멈춘다(2026-12-02 결정 2).
   - 버린 안: Goal이 도는 thread는 자동 정리에서 빼기. 목록이 정리되지 않아 쓸 수 없다.
4. **새 판단 요청과 승인은 t3code 알림으로 보낸다.** card 진행이 thread에 쌓이지 않으므로(2026-12-02 결정 4) 사용자가 알아챌 신호가 따로 있어야 한다.
5. **휴대폰 화면(시트)도 4단계에 넣는다.** 웹 화면 다음 순서로 한다.
6. **보드 편집은 화면 대신 도구로 내고, 4단계 안에서 끝낸다.**
   - 먼저 브리지에 ACP 슬래시 명령(`/board …`)을 둔다. 모델 없이 바로 고치고 다른 ACP 클라이언트에서도 된다.
   - 이어서 엔진 MCP 창구와 그것을 설명하는 skill을 만들어 t3code의 다른 에이전트도 보드를 읽고 고치게 한다. 검증 단위는 나누되 뒤로 미루지 않는다.
   - 대화 안에서는 지금처럼 계획자가 `edit_kanban_board`로 고친다.

## 서브에이전트 목록이 보드 에이전트의 Goal과 역할을 알린다 (2026-12-06)

- 계기: t3code fork에 card 에이전트 메뉴를 만든다(설계 문서 4단계, 정한 것 3). Goal의 카드 에이전트와 검증자는 Goal을 시작한 대화의 세션 subagent라서 `GET /api/sessions/:session/subagents`에 채팅의 subagent와 섞여 나온다.
- 결정: `SubagentView`에 `board`를 더한다. 보드가 띄운 에이전트면 Goal instance, 카드 id(Goal 자체의 에이전트면 null), 역할(`card`, `card_verify`, `goal_verify`, `outcome_verify`, `goal_merge`)이고, 채팅 turn이 띄운 에이전트면 null이다. 서버가 에이전트가 마지막으로 돈 run id(`kanban:`로 시작하는지)와 보드가 붙인 이름으로 채운다(`kanban/board-run.ts`의 `boardAgentOf`).
- 이유: 화면마다 이름 규칙을 해석하면 이름을 바꿀 때 화면이 소리 없이 틀린다. 이름 규칙은 그것을 만드는 엔진에 한 번만 둔다. 이름만 보면 채팅 모델이 `card-…`라고 이름 붙인 helper도 카드로 읽히므로 run id를 함께 본다.
- 버린 안: 표에 역할 컬럼을 더하기. 이미 저장된 행에도 run id와 이름이 있어 migration 없이 읽을 수 있다.

## 사람이 card 에이전트에게 글을 보낸다 (2026-12-06)

- 계기: t3code fork의 card 에이전트 화면에서 에이전트에게 글을 보낸다(설계 문서 4단계의 4b). 사용자 결정은 위 "t3code 보드 패널(4단계)의 동작을 정한다"의 1이다. 여기에는 그것을 엔진에서 어떻게 했는지를 적는다.
- 실행 중인 에이전트: 글을 자식 세션(`subagent-<id>`)의 대기열에 넣고, 자식 run이 채팅과 같은 `QueueDelivery` hook으로 도구 호출이 돌아온 직후에 사용자 turn으로 읽는다. 자식의 attempt가 시작할 때 받기를 열고 run이 끝나 결과를 알리기 전에 닫는다. 닫을 때 읽지 않은 글은 `failed`(`agent_ended`)가 된다. 받기 확인과 대기열 추가, 닫기와 실패 처리를 한 잠금 안에서 해서 닫힌 뒤에 들어와 영영 기다리는 글이 없다. 이 글은 사람이 쓴 것이라 자식 세션의 `user` node가 된다(전에는 자식 세션에 `user` node가 없었다).
- 끝난 card 실행 에이전트: 카드의 사다리 `generation`을 그 에이전트의 세대(이름 `card-<카드>-g<세대>`)로 되돌리고 글을 카드 `notes`에 더한다. 다음 시도가 같은 이름의 에이전트, 곧 그 대화에서 그 글부터 이어 간다. 카드 상태별로: in_progress는 돌던 시도를 멈추고 ready, verify는 수정된 카드처럼 in_progress, blocked·human_decision은 사람이 ready로 옮긴 것처럼(새 실패 연속, 열린 판단 요청은 닫음), ready는 실패 연속과 대기만 지운다. backlog는 옮기지 않는다. 의존 카드나 보류(hold)를 건너뛰게 되기 때문이다. 그 카드는 돌 때 글을 받는다.
- 앞선 세대로 돌아간 카드의 다음 배달은 그 세대의 가장 최근 run을 `previousRun`으로 본다(`CardAttempts.lastRun`). 가장 최근 run만 보면 다른 세대의 run이라 "앞 대화는 여기 보이지 않는다"는 안내가 붙는데, 실제로는 그 대화가 이어진다.
- 다시 열 수 없는 카드(done, Plan에 없음, 보드가 돌지 않거나 다른 Goal): 글을 카드 id·제목과 함께 Goal 대화의 대기열에 사용자 turn으로 넣고 대화를 깨운다. 실행 중이면 다음 도구 경계나 다음 turn에, 쉬고 있으면 바로 다음 turn으로 계획자가 읽는다. orchestrator 알림이 아니라 사용자 turn으로 한 까닭: 사람이 쓴 글이라 사용자 말의 권한(보드 고치기, 기억 정정)을 가져야 하고, 알림은 새 sender를 받으려면 migration이 필요하다.
- 끝난 검증·병합 에이전트와 채팅의 서브에이전트: 409 `agent_finished`로 거절한다.
- 화면이 무엇이 일어났는지 말하도록 답을 `Queued`(201), `CardReopened`(202, 카드의 지금 상태), `SentToPlanner`(202)로 나눈다.
- 실시간 대화: 자식이 단계를 저장하면 1초 뒤에 부모 세션에 새 주제 `subagent-progress`를 한 번 알리고, 그 사이의 단계는 그 한 번에 묶는다. 계획 문서는 `subagents`를 다시 쓰자고 했지만, 단계는 목록을 바꾸지 않는데 `subagents`를 받은 화면(앱의 웹 페이지 포함)은 목록 전체를 다시 읽는다. 실제 대화에서 목록은 약 860KB였다.
- 가벼운 목록: `GET /api/sessions/:session/subagents?brief=1`은 task와 answer를 SQL에서 앞 200자만 읽는다. fork의 보드 피드가 이것을 쓴다. (2026-12-07 "서브에이전트의 상태를 본문 없이 따로 읽는다"에서 상태만 담는 endpoint로 대신했다. fork가 옮기면 지운다.)
- 대화를 지울 때 그 서브에이전트 세션의 대기열 글도 지운다. 그러지 않으면 외래 키가 자식 세션 삭제를 막는다.
- 버린 안: 끝난 에이전트에게 보낸 글을 자식의 대기열에 넣고 다음 attempt의 첫 단계에서 읽히기. 대기열 전달은 도구 경계에서만 하므로 첫 단계에 넣으려면 전달 규칙을 바꿔야 하고, 카드 다음 시도의 메모(`notes`)가 이미 같은 일을 한다.

## 서브에이전트의 상태를 본문 없이 따로 읽는다 (2026-12-07)

- 계기: 4b에서 더한 `GET /api/sessions/:session/subagents?brief=1`(task와 answer를 앞 200자로 자른 목록)을 사용자가 마음에 들어 하지 않았다. 목록의 `lastTask`·`lastAnswer`는 화면에 보이려고 둔 사본이고, 자식의 대화 전체는 chat state `subagent-<id>`에 있다. 가장 큰 Goal 대화는 에이전트가 246개이고 task와 answer를 합쳐 약 215만 자였다. 결과 검증자의 task는 평균 2만 자, 가장 긴 것이 4.4만 자다.
- 결정(사용자, 2026-12-07): 서브에이전트(일 하나. 보드에서는 카드 실행 한 번이나 검증 한 번)의 상태만 id별로 돌려주는 endpoint를 따로 둔다. 화면은 상태를 여기서 읽는다. 엔진 앱의 "작업 중" 항목은 task 대신 짧은 이름을 보인다. 보드 에이전트는 역할과 카드 제목을, 보드 밖의 에이전트는 이름만 보인다.
- 본문을 목록에서 빼는 이유: 목록에 본문을 둔 것은 자식의 대화를 읽을 화면이 없던 때의 대신이었다("서브에이전트 실행과 자식 승인 중계", 2026-09-15). 지금은 Work Trace의 작업 상세와 fork의 에이전트 탭이 대화를 따로 읽는다. 본문을 쓰는 화면도 거의 없었다. fork의 Card agents 블록은 본문을 보이지 않고, 엔진 앱에서는 입력창 위 "작업 중" 항목의 두 줄뿐이었다(Work Trace 상세의 "마지막 답"은 대화 기록 응답을 읽는다). 그런데 화면은 `subagents` 주제를 받을 때마다 목록 전체를 다시 읽으므로, 잘라도 에이전트 수만큼 본문이 오간다.
- 계약: `GET /api/sessions/:session/subagents/status`는 `SubagentStatusView` 배열을 오래된 것부터 돌려준다. 항목마다 id, name, status, error, createdAt, updatedAt, board가 있다. `?id=`를 되풀이하면 그 에이전트만 담고, 세션에 없는 id는 뺀다. 없는 세션은 404 `session_not_found`다. 서버는 `subagents` 행의 task와 answer 컬럼을 읽지 않는다. 고정 경로 `status`는 대화 기록 경로 `…/subagents/:subagent`보다 먼저 맞는다(에이전트 id는 UUID다).
- 카드 제목: 보드 에이전트의 `board`에는 서버가 Plan에서 찾은 `cardTitle`을 더한다. 카드가 대화의 지금 Goal의 것일 때만 채우고, Goal 자체의 에이전트, Plan에서 빠진 카드, 앞선 Goal의 카드는 null이다. 카드 id는 Plan이 정하므로 앞선 Goal의 카드와 겹칠 수 있다. 화면은 Plan을 따로 읽어 맞추지 않아도 된다.
- 엔진 앱: 입력창 위의 "작업 중" 목록과 Stop이 끝낼 일이 있는지 보는 곳이 이 endpoint를 읽는다. 항목은 보드 에이전트면 역할(카드 작업, 카드 검증, 결과 검증, Goal 검증, Goal 브랜치 충돌 해결)과 그 아래 카드 제목을, 그 밖의 에이전트면 "서브에이전트 <이름>"만 보인다. 승인을 요청한 서브에이전트의 이름은 승인 대기 응답(`RelayedApprovalView.requester`)에 있어 그대로 보인다. 엔진 안에서 멈춤이 돌고 있는 자식을 찾을 때도 상태만 읽는다.
- 남긴 것: 전체 목록 `GET …/subagents`와 `?brief=1`은 t3code fork의 보드 피드(`readBoardAgents`)가 상태 endpoint로 옮길 때까지 둔다. fork는 다른 작업(4d)이 merge된 뒤에 옮긴다. 옮긴 뒤 `brief`를 지우고, 다른 사용처가 없는 전체 목록 endpoint도 지운다. 에이전트 하나의 대화 기록 응답(`…/subagents/:subagent`)의 `subagent`는 그대로 `SubagentView`다. Work Trace 상세의 "마지막 답"이 이것을 읽는다.
- 지움(2026-12-07): fork의 보드 피드가 상태 endpoint로 옮긴 뒤(fork 커밋 `25ad4ab628`) 전체 목록 `GET …/subagents`와 `?brief=1`을 지웠다. 엔진의 `AgentChat.subagents`와 `Subagents.list`도 함께 지웠고, 본문이 필요한 곳은 에이전트 하나씩(`Subagents.find`, 대화 기록 응답) 읽는다.
- 버린 안: `?brief=1`을 기본으로 하기. 자른 본문도 쓰는 화면이 없고, 목록이 에이전트 수에 비례해 커지는 것은 그대로다.

## 다른 기기에서 한 구독 로그인을 붙여 넣은 주소로 끝낸다 (2026-12-07)

- 계기: 5단계(설정 옮기기) 계획의 엔진 추가 E1. 휴대폰이나 원격 웹에서 로그인 링크를 열면, 로그인을 마친 브라우저는 그 기기의 localhost로 돌아가므로 엔진의 콜백 수신기(OpenAI `127.0.0.1:1455`, Anthropic은 그때 정한 localhost 포트)에 닿지 않는다. t3code에는 브라우저가 끝난 주소를 붙여 넣는 칸(`acceptsCallback`)이 이미 있다.
- 결정: `POST /api/accounts {intent: "complete", provider, callbackUrl}`을 둔다. 엔진은 주소가 `add`로 시작한 로그인의 redirect 주소(http, host, port, path)이고 state가 같은지 확인한 뒤, 수신기와 같은 코드(`redeem`)로 code를 교환해 토큰을 저장한다. 계정 게시와 선택, `auth` 알림은 수신기로 끝난 로그인과 같다. 답은 새 계정이 게시된 뒤의 계정 목록이다.
- 수신기와 붙여넣기는 한 로그인의 접수 표시를 함께 쓴다. 먼저 접수한 쪽만 code를 교환하고, 로그인이 끝나면 수신기는 닫힌다.
- 수신기와 다른 점: 주소가 아니거나 다른 로그인의 state를 가진 주소를 붙여 넣으면 거절만 하고 로그인은 계속 기다린다. 수신기는 state가 틀린 요청을 받으면 로그인을 끝낸다. 그 요청은 다른 페이지가 이 기기의 포트로 보낸 것일 수 있기 때문이다. 붙여넣기는 사람이 손으로 하는 일이라, 앞선 로그인의 주소를 잘못 넣었다고 처음부터 다시 하게 하지 않는다. state는 32바이트 난수(Anthropic은 PKCE verifier)이고 요청은 `SameSite`를 거치므로 여러 번 받아도 맞힐 수 없다. code 없이 error만 있는 주소는 제공자의 답이므로 수신기처럼 로그인을 끝낸다.
- 이미 끝난 로그인: 끝난 로그인을 다음 로그인 전까지 기억해, 그 로그인의 state를 가진 주소면 409 `login_already_completed`로 답한다. 성공 답으로 하지 않은 까닭은 이번 요청이 아무것도 바꾸지 않았음을 화면이 알 수 있게 하려는 것이다. fork는 이것을 성공으로 보여도 된다. state가 다르면 `callback_state_mismatch`다.
- 거절 code: 400 `invalid_callback_url`(주소가 아님, 그 로그인의 redirect 주소가 아님, code도 error도 없음), 400 `callback_state_mismatch`, 409 `login_not_pending`(시작한 로그인이 없거나 콜백 없이 취소되거나 시간이 지남), 409 `login_already_completed`, 502 `login_denied`(주소에 제공자의 오류가 있음. allowlist에 있는 OAuth 오류 code만 `reason`에 싣는다), 502 `account_login_failed`(code 교환이나 저장, 계정 게시 실패).
- 붙여 넣은 주소, code, state, 토큰은 답, 오류, 로그에 남기지 않는다.
- 남은 것: 로그인은 시작한 뒤 2분이 지나면 끝난다(수신기와 같은 시간). 다른 기기에서 로그인하고 주소를 옮겨 붙이기에는 빠듯할 수 있다. fork 화면으로 해 보고 정한다.

## 보드 편집 도구가 웹 보드의 일을 모두 한다 (2026-12-07)

- 계기: 위 "t3code 보드 패널(4단계)의 동작을 정한다"의 6(보드 편집은 화면 대신 도구로)에서 처음 낸 `/board`와 엔진 MCP 창구는 카드의 일곱 가지(보류, 풀기, 다시 대기열, 승인, 취소, 옮기기, 더하기)만 했다. 엔진 웹 보드에는 카드 고치기와 실행 중인 카드의 변경 요청, 다른 대화로 옮기기, Plan 닫기, 판단 답, 칸반으로 전환, 루프 다시 돌리기, 결과 다시 검증, 대상 브랜치 바꾸기, Goal 사이의 기다림, 프로젝트의 Goal 순서가 더 있었다. 웹 화면 없이 이것들에 닿을 길이 없었다.
- 결정: 웹 보드가 하는 일을 모두 `goal-board`에 한 번씩 두고, `/board`와 MCP 창구가 같이 쓴다. 엔진 API는 바꾸지 않는다. 모두 웹 보드와 같은 요청(`BoardEdit`, `BoardIntent`, `KanbanCommand`, 판단 답, 프로젝트의 `MoveGoal`)이라 카드 열의 규칙과 변경 알림은 앱의 핸들러에 그대로 남는다.
- `/board` 낱말: 보기(`show [카드]`, `goals`), 카드(`add`, `edit`, `criteria`, `depends`, `move`, `hold`, `release`, `requeue`, `approve`, `cancel`, `transfer`), 판단(`answer`), Plan과 보드(`close`, `start`, `restart`, `recheck`, `retarget`, `wait`, `unwait`, `order`). 도움말은 이 네 묶음으로 보인다.
- MCP: `change_goal_board`의 `change`에 `edit`, `transfer`, `close`, `start`, `restart`, `recheck`, `retarget`, `wait`, `unwait`, `order`를 더하고, 판단 답은 도구 `answer_goal_decision`으로 따로 둔다. 판단은 묻는 것, 사실, 고를 답이 종류마다 달라 한 도구의 설명에 따로 적는 편이 모델이 덜 틀린다. `read_goal_board`는 열린 판단(`_tag` 없이 `kind`와 `facts`), 칸반 보드의 상태(`running`), 카드의 완료 조건과 계약을 더 보인다. `list_goals`는 Goal 순서(`order`)를 더 보인다.
- 고치기는 늘 `EditCard`로 보낸다. 에이전트가 일하는 카드의 변경은 앱이 요청으로 남기므로(웹 보드의 `ChangeRequest`와 같은 결과) 도구가 카드 상태를 다시 판단하지 않는다.
- 다른 대화의 Goal은 대화 id로 가리키고, 그 id로 시작하는 네 글자 이상의 글도 받는다(맞는 대화가 하나일 때만). t3code에서 쓰는 사람은 엔진의 대화 id를 모르므로 `/board goals`가 id 앞 여덟 글자를 보인다. 제목으로 가리키는 것은 버렸다. 제목은 겹치거나 없을 수 있다.
- 판단 답은 그 판단이 받는 답인지 먼저 확인하고(`choice_invalid`와 고를 답), 방금 읽은 사실(`factsSeq`)에 답한다. 그사이 사실이 바뀌면 앱이 `facts_changed`로 거절한다.
- 남긴 것: `/board`는 카드 계약의 나머지(경계, 위험, 필요한 근거, 사람 판단)를 고치지 않는다. 입력창의 낱말이 너무 늘어 MCP의 `edit`에만 두었다. 카드의 작업 폴더와 브랜치 보기, 보호 브랜치와 프로젝트 순서(설정 화면의 것)는 보드 편집이 아니라서 이번에 넣지 않았다.
- 버린 안: 판단 답을 `change_goal_board`의 한 가지로 두기. 거절 코드와 고를 답이 카드 변경과 섞이고, 설명이 한 도구에 몰린다. `wait`·`unwait` 대신 기다릴 Goal 목록 전체를 받기. 웹 보드의 스위치처럼 하나씩 켜고 끄는 편이 사람이 쓰기 쉽고, 모델이 목록을 다시 쓰다 다른 Goal을 빠뜨리지 않는다.

## Goal을 정하는 동안 파일을 바꾸는 호출은 거절한다 (2026-12-07)

- 계기: t3code 화면 확인 중 `/goal`로 시작한 대화에서 Haiku가 Goal과 Plan을 저장하지 않고 바로 fork 저장소에 `docs/readme-summary-memo.md`를 썼다. 그 대화의 phase는 shaping이었다. 계획자는 shaping에서도 일반 대화의 도구를 모두 받고, 안내문으로만 카드의 일을 대신하지 말라고 했다(`plannerOwnWork`).
- 결정(사용자, 2026-12-07): Goal을 정하는 단계에서는 파일 쓰기와 명령 실행 도구를 뺀다.
- 방식: 도구 목록은 그대로 두고 부를 때 거절한다. 새 hook `goalShapingFence`(`workflow/shaping-fence.ts`)는 대화의 지금 phase가 shaping이면, 작업 폴더를 바꿀 수 있는 호출(`changesWorkFolder`)을 `goal_shaping`으로 거절한다. 파일 쓰기와 지우기, 밖 쓰기와 지우기, `save_code_skill`, `run_skill`, `run_code`, 서브에이전트, `delegate_to_agent`, 보기만 하는 것이 아닌 `run_command`가 여기에 든다. 반복 guard 다음, gate 앞에 두므로 거절된 호출은 검토되거나 사용자에게 묻지 않는다.
- 목록에서 빼지 않은 까닭: phase마다 도구가 바뀌면 요청의 prompt cache가 tools부터 깨진다("도구 정의나 system prompt가 바뀐 요청은 다시 계산한다 (2026-11-08)"). 지금은 모든 phase가 같은 도구를 받아 이 문제가 없다.
- phase는 호출할 때 읽는다. Goal을 시작하는 run은 중간에 chat에서 shaping으로 넘어가기 때문이다. 읽기 도구를 부를 때는 phase를 읽지 않는다.
- 안내문: shaping 지침에서 계획자가 직접 할 일을 바꿨다. 파일을 바꾸는 호출은 거절되고, 사용자가 지금 요청한 작은 변경도 Plan의 카드로 넣는다고 적는다. running의 안내(git 상태, 패키지 설치, 사용자가 요청한 작은 변경은 직접 해도 된다)는 그대로다.
- 범위: 대화의 run만 막는다. 카드 에이전트와 검증자는 서브에이전트 경로로 돌아 이 hook을 거치지 않는다. MCP 도구(프로젝트 MCP 서버, t3code가 넘긴 서버)는 built-in이 아니어서 `changesWorkFolder`가 세지 않으므로 막지 않는다.
- 받아들인 것: shaping에서는 조사용 서브에이전트도 부를 수 없다. 서브에이전트는 파일을 쓸 수 있기 때문이다. 계획자는 직접 읽고 찾는다. `git fetch`나 `git switch`처럼 저장소 상태를 바꾸는 명령도 shaping에서는 거절된다.
- 버린 안: shaping의 도구 목록에서 빼기(위 cache 문제). 서브에이전트는 허락하고 자식 run에 같은 울타리를 치기. 자식의 hook이 부모 대화의 phase를 읽어야 하고, 자식이 막힌 결과를 부모가 다시 해석해야 한다.

## 대화를 고른 지점에서 갈라 새 대화로 잇는다 (2026-12-07)

- 계기: 엔진을 t3code fork의 기본 화면으로 옮기는 작업의 엔진 기능. t3code는 스레드의 한 턴을 골라 거기까지를 새 스레드로 가르고, ACP `session/fork`를 지원하는 provider에서만 이 메뉴를 보인다. 엔진 브리지에는 `session/fork`가 없었다.
- 결정(사용자, 2026-12-07): 고른 지점까지의 대화 메시지만 새 대화로 복사한다. 진행 중인 Goal과 카드는 가져가지 않는다. 복사한 메시지는 기억에 다시 넣지 않아서, 같은 내용이 두 번 떠오르지 않게 한다.
- 기억: 새 표 `session_forks(session_id, source_session_id, through_seq)`가 갈래가 어느 대화의 어느 node까지를 이어받았는지 적는다. 갈래는 원본의 node 가운데 seq가 `through_seq` 이하인 것을 자기 것처럼 읽는다. 원본도 갈래이면 그 원본까지 거슬러 올라가고, 각 단계의 지점 가운데 앞선 것까지 읽는다. 이렇게 읽는 곳은 이어 가는 run이 답할 사용자 턴(`latestOfKind`), 권한 검토가 보는 최근 node(`recentOfKind`), compaction과 모델 전환이 찾는 도구 결과(`toolResultIds`)와 사용자 턴(`userMessages`), 기억 보충이 "이 대화의 것"으로 치는 매치(`carriedTexts`)다. 검색의 색인은 그대로다. node는 원본의 것 하나뿐이다.
- 자르는 곳: 고른 메시지가 속한 run의 끝까지 복사한다. 다음 run을 시작하는 메시지(사용자의 말, 또는 orchestrator가 run을 시작한 메시지) 앞에서 자른다(`forkCut`). 도는 run에 끼어든 작업 알림은 run을 시작하지 않으므로 함께 간다. 메시지를 고르지 않으면 대화 전체를 복사한다.
- `through_seq`: 자른 곳 뒤의 첫 사용자 턴을 기억이 기록한 node의 seq에서 1을 뺀 값이다. 그런 턴이 없으면 지금까지 기록된 마지막 seq다.
- 함께 가는 것: 메시지(화면에 보이는 메시지도 `saveThread`가 같이 쓴다), 제목, 대화의 모델과 권한 모드, 작업 폴더(브리지는 에디터가 넘긴 cwd를 준다), 요약(끝이 복사한 메시지 안에 있을 때만), `/compact`와 모델 전환이 남긴 metadata. 두 metadata는 메시지에 묶여 있어서 그 메시지가 없는 갈래에서는 쓰이지 않는다. 가지 않는 것: Goal, Plan과 카드, 대기열, 승인, 서브에이전트, 되돌리기 지점, context usage(원본 전체를 잰 값), MCP 서버(브리지가 `session/fork`의 `mcpServers`로 다시 붙인다).
- 외부 ACP 에이전트가 답하는 대화는 409 `external_agent_conversation`으로 거절한다. 그 대화의 기록은 그 에이전트가 가진다.
- API: `POST /api/sessions/:session/fork {throughMessageId?, worktreePath?}`는 201 `Session`이다. 404 `session_not_found`, 404 `fork_point_missing`(그 id의 메시지가 없음), 409 `external_agent_conversation`, 422 `worktree_rejected`. 대화는 git이 폴더를 확인하도록 transaction 밖에서 만들고, 복사가 실패하면 지운다.
- 브리지: `initialize`에서 `sessionCapabilities.fork._meta["context-agent"].forksFromTurn = true`를 알린다. prompt의 메시지마다 `session_info_update`의 `_meta["context-agent"].userMessageId`로 앱이 저장한 메시지 id를 알린다(run이 시작된 뒤, run을 조종하러 들어간 메시지, 앱이 스스로 시작한 run에 남긴 메시지). `session/fork`는 `_meta["context-agent"].throughMessageId`를 읽어 그 메시지까지 가른다.
- 원본 삭제: 원본을 지우면 그 node도 지워지므로, 갈래는 복사한 메시지는 가진 채 그 부분의 기억을 잃는다. 원본이 다른 대화의 갈래였으면 갈래가 그 대화를 가리키도록 옮겨(지점은 둘 중 앞선 것), 그 대화가 기록한 부분은 계속 읽는다.
- 받아들인 것: 도구 경계에서 run에 합류한 조종 메시지는 사용자의 말이라 새 run의 시작으로 센다. 그래서 그 앞 턴에서 가르면 run의 나머지 답은 복사되지 않는다. 새 사용자 메시지 없이 이어 간 run은 앞 턴의 run에 속해 앞 턴과 함께 간다. 자른 곳과 다음 사용자 턴 사이에 orchestrator가 시작한 run의 node는 메시지는 복사되지 않아도 기억으로 이어받는다. orchestrator의 메시지는 기억이 턴으로 기록하지 않아 seq를 찾을 수 없기 때문이다. 원본이 갈라진 뒤에 기록한 node는 이어받지 않는다.
- 버린 안: 복사한 메시지를 갈래의 기억에 다시 기록하기, 원본의 node를 갈래의 session id로 복제하기. 둘 다 같은 내용이 검색에 두 번 뜬다(위 결정). 갈래를 원본 대화의 가지(branch)로 두기. 엔진의 대화는 한 줄이고, t3code도 갈래를 독립된 스레드로 다룬다.

## 에디터의 로그인을 ACP 브리지가 받는다 (2026-12-07)

- 계기: 5단계(설정 옮기기) 계획의 엔진 추가 E2. 브리지는 `authMethods`를 비워 두고 `authenticate`에 아무 일도 하지 않았다. 앱이 로그인하지 않았으면 `session/new`를 내부 오류로 거절해서, Zed 같은 에디터는 로그인을 내놓지 못하고 "앱에서 로그인하라"는 글만 보였다.
- 결정(사용자, 2026-12-07, 계획의 9번 "나"): 브리지가 ACP 로그인을 받는다. `initialize`에서 구독 둘(`openai` "ChatGPT", `anthropic` "Claude")을 agent 방식으로 알린다. `authenticate`는 앱에 그 provider의 계정을 더하는 로그인을 시작하고(`POST /api/accounts {intent: "add"}`), 앱이 답한 로그인 페이지를 이 컴퓨터의 브라우저로 연 뒤, 로그인이 끝날 때까지 기다린다. 계정 이름은 `<이름> <계정 수 + 1>`이다. t3code의 provider 로그인과 같다. 이름은 앱에서 바꿀 수 있다.
- 로그인이 필요하다는 응답: `session/new`가 앱의 현재 provider를 읽어, 구독이면 그 이름을 적은 auth-required(-32000)로 거절한다. 그래서 에디터는 로그인을 내놓는다. 다른 요청에서 앱이 `login_required`로 거절해도 auth-required로 옮긴다. OpenAI 호환 endpoint는 로그인할 것이 없으므로 앱에서 endpoint를 확인하라는 내부 오류로 둔다.
- 이 컴퓨터의 앱만: 로그인 페이지는 브리지가 도는 컴퓨터에서 열리고, provider는 앱이 도는 컴퓨터의 localhost로 돌려보낸다. 그래서 앱 주소가 loopback일 때만 방식을 알리고, 다른 컴퓨터의 앱이면 빈 목록을 알리며 `authenticate`를 거절한다. 다른 기기의 브라우저로 하는 로그인은 t3code의 붙여넣기 칸(E1)이 맡는다.
- 끝: 로그인이 `completed`로 끝나면 성공이다. 실패, 취소, 키체인 오류로 끝나면 그 까닭을 답한다. 150초 안에 끝나지 않으면 멈췄다고 답한다. 앱의 로그인은 2분이 지나면 스스로 끝난다. 실패로 끝난 뒤에는 앱의 로그인을 취소해, 앱이 브라우저를 기다리지 않게 한다.
- 브라우저 열기: 실행 파일이 페이지를 열던 `openInBrowser`를 `memory-agent/open-in-browser`로 옮겨 둘이 함께 쓴다. Windows는 `cmd /c start` 대신 `rundll32 url.dll,FileProtocolHandler`를 쓴다. cmd는 URL을 `&`에서 자르는데, 로그인 URL에는 `&`가 여럿 있다.
- t3code fork: fork의 ACP 런타임은 auth-required를 받으면 알려진 첫 agent 방식으로 `authenticate`를 스스로 부른다. 그러면 사용자가 고르지 않은 ChatGPT 로그인 페이지가 열린다. context-agent 런타임은 이 자동 호출을 끄고(`authenticateOnAuthRequired: false`), 로그인은 Settings → Providers의 context-agent 로그인이 맡는다.
- 받아들인 것: 현재 provider가 Claude인데 ChatGPT에 로그인하면 `authenticate`는 성공하지만 `session/new`는 다시 Claude를 적어 거절한다. 로그인을 끝낸 뒤 앱의 모델을 바꾸는 일까지 브리지가 하지는 않는다.

## t3code의 skill 목록과 끄기를 엔진 skill에 잇는다 (2026-12-07)

- 계기: 5단계(설정 옮기기)에서 엔진에만 있던 skill 설정. t3code는 provider마다 skill 목록을 composer의 `$` 메뉴와 설정의 도구 화면에 보인다. 사용자가 skill을 끄면(프로젝트, 전역, 스레드 설정의 `disabledSkills`) 다음 provider 세션부터 그 skill을 쓰지 않게 한다. context-agent provider는 목록을 내놓지 않았고, 끈 skill도 엔진에 닿지 않았다.
- 결정(사용자, 2026-12-07, "t3에 이미 기능있거나 정책있으면 그거 우선"): 목록을 보이고, 고르고, 끄는 일은 t3code의 것을 그대로 쓴다. 엔진은 목록을 내주고, 고른 skill을 읽고, 끈 skill을 뺀다.
- 목록: 앱 API `GET /api/projects/skills?folder=<폴더>`가 폴더의 skill 카탈로그를 돌려준다. t3code가 provider의 작업 폴더마다 목록을 묻기 때문에(`snapshotForCwd`) 프로젝트 id가 아니라 폴더로 묻는다. 폴더에 등록된 프로젝트가 있으면(root가 그 폴더이거나, 폴더가 worktree인 저장소의 root) 그 프로젝트의 카탈로그를 그 폴더에 커밋된 skill 폴더로 만든다. 없으면 builtin, 사용자, 그 폴더에 커밋된 skill이다. 대화가 저장한 후보는 대화마다 다르므로 이 목록에 없다.
- 고르기: t3code의 `$` 메뉴는 고른 skill을 글에 `$<이름>`으로 넣는다. 브리지는 명령이 아닌 prompt에 `$`가 있으면 대화의 run이 보는 skill 목록(`GET /api/sessions/:id/skills`)에서 글이 부른 skill을 찾아, skill마다 "read_skill로 읽고 그 지침을 따르라"는 줄을 글 앞에 붙인다. 앱 페이지의 `/skill`이 보내는 것과 같은 모양이고, 그 줄도 사용자 말로 저장된다. 이름은 긴 것부터 맞추고, 이름 뒤에 이름의 글자가 이어지면 그 이름이 아니다. `$HOME` 같은 글은 그대로 간다.
- 끄기: 대화마다 끈 skill 이름을 `sessions.disabled_skills`(JSON 배열)에 둔다. 브리지는 `session/new`, `session/load`, `session/fork`의 `_meta["context-agent"].disabledSkills`를 매번 통째로 넘긴다(`POST /api/sessions/:id/disabled-skills`). t3code는 provider 세션을 열 때 끈 skill을 정하므로, 다시 열 때마다 새 목록이 온다. 끈 skill은 그 대화의 run(서브에이전트와 그 대화 Goal의 카드 포함)이 `find_skill`, `read_skill`, `run_skill` 모두에서 보지 못한다. 이름은 t3code처럼 대소문자를 가리지 않는다. 설정 화면의 목록과 다른 대화는 끄기를 보지 않는다.
- 받아들인 것: 대화를 연 뒤 t3code에서 끈 skill은 다음에 그 대화를 열 때 적용된다. t3code의 다른 provider와 같다. 끈 skill을 `$`로 부르면 읽기 줄이 붙지 않고 글만 간다.
- 버린 안: 끄기를 프로젝트 설정으로 저장하기. t3code는 스레드마다 다른 목록을 줄 수 있고, 엔진 대화가 t3code 스레드 하나에 맞는다. 고른 skill을 시스템 프롬프트에 넣기. 엔진은 skill을 도구로만 모델에 보이고(목록을 프롬프트에 싣지 않는다), `/skill`과 같은 길을 쓰면 새 규칙이 필요 없다.

## t3code에서 `/image`로 이미지를 만든다 (2026-12-07)

- 계기: 엔진 웹 작성창에만 있던 이미지 생성. t3code의 context-agent 스레드에는 이미지를 만들 길이 없었다.
- 결정(사용자, 2026-12-07, "t3code에서 쓸 수 있게 만들기 + 직관성 맞추기"): 브리지가 `/image <설명>` 명령으로 그 메시지를 이미지 요청으로 넘긴다. 유료 실행 전 확인은 t3code의 승인 카드로 받는다. 설정 둘("이미지 생성 사용", "Claude에서 이미지 생성")은 t3code 설정의 도구 페이지에 둔다.
- 흐름: 브리지는 `이미지 생성` 도구 호출(kind `other`)을 알리고 같은 호출로 유료 실행을 묻는다. 허용하면 `POST /api/sessions/:id/images`를 `approved: true`로 부른다. 웹 작성창이 생성 모드를 고른 것으로 유료 동의를 삼는 자리를 이 물음이 맡는다. Claude 대화처럼 이미지 공급자가 다르면 앱이 `cross_provider` 승인을 요구하고, 브리지가 웹의 대화상자와 같은 세 답(이번만 허용, 항상 허용, 취소)으로 한 번 더 묻는다. "항상 허용"은 동의를 `always`로 저장한다. 앱은 지금처럼 프롬프트, `generate_image` 호출, 결과를 대화에 적는다.
- 보이기: t3code가 Codex의 이미지 생성을 보이는 방식을 따른다. 작업 줄에 도구 호출이 남고, 답에 저장된 파일을 `![](<절대 경로>)`로 붙인다. t3code는 이 기계의 이미지 파일을 자산 URL로 바꿔 대화 안에 그린다. 그래서 앱의 `GeneratedImage`에 저장 파일의 절대 경로 `file`을 더했다. 도구 출력에 이미지 바이트를 넣으면 t3code는 작업 줄을 펼쳐야만 보이므로 쓰지 않는다.
- 승인 카드의 단추: t3code의 기본 단추는 "Always allow this session"이고 브리지의 `allow_always`(동의를 계속 저장)와 뜻이 다르다. 그래서 포크의 context-agent flavor가 브리지가 보낸 선택지 이름으로 단추를 쓴다(Kiro, Antigravity가 쓰는 `approvalOptions`). 다른 승인도 브리지의 "이번 한 번 허용", "거부"로 보인다.
- 받아들인 것: 앱이 다른 기계에 있으면(`CONTEXT_AGENT_URL`) 답의 그림은 보이지 않고 작업 줄의 `savedPath`만 남는다. Claude 대화에서 처음 만들 때는 유료와 공급자 두 번을 묻는다. 두 물음은 동의하는 대상이 다르다. 명령 목록은 설정과 상관없이 늘 `image`를 내놓고, 꺼져 있으면 거절이 켜는 곳을 말한다.
- 버린 안: 답에 data URI로 이미지를 싣기. t3code 대화 기록에 수 MB의 글이 남는다. 앱의 첨부 URL을 싣기. 브라우저가 앱에 직접 닿아야 하고, 첨부 경로는 다른 사이트의 삽입을 거절한다(`Sec-Fetch-Site: cross-site`).

## 판정 없이 끝난 검사를 계획자에게 알리고 다시 걸게 한다 (2026-12-08)

- 계기: 사용자의 칸반 보드에서 결과 둘(O2b, O6)이 한참 "확인 대기"에 머물렀다. 검증자 모델을 고정한 계정이 공급자의 월 사용 한도에 걸려 다시 확인한 검증도 판정 없이 끝났다. 판정 없이 끝난 결과 검사는 저절로 다시 돌지 않는다(2026-11-11 "결과 검증이 판정 없이 끝나면 이유를 보드에 싣고 다시 확인 버튼을 둔다"). 그런데 계획자는 그것을 듣지 못했고, 보드는 한도 탓인지도 보이지 않았다. 계획자가 들은 것은 이전 Goal head에서 실패한 Goal 전체 검증의 "카드를 더하라"(`goal_unverified`)였다. 계획자는 "검증을 다시 거는 수단이 없으니 확인 카드를 더하겠다"고 답했다.
- 결정(사용자, 2026-12-08, "1,2 돌리고 3은 추천대로"):
  1. 검증자 run이 판정 없이 끝나면 `VerdictFailure.NotFinished`에 그 run의 `RUN_ERROR` 코드를 싣는다(`code`). 보드는 "검증이 끝나지 않았습니다: 검증자 계정의 사용 한도가 남지 않았습니다"처럼 원인을 붙인다.
  2. 결과 검사나 Goal 브랜치의 지금 head에서 한 Goal 전체 검증이 판정 없이 끝나면 새 이유 `checks_unjudged`로 계획자를 깨운다. `goal_unverified`는 지금 head의 Goal 전체 검증이 `Rejected`일 때만 알린다. 실패한 head에서 Goal 브랜치가 옮겨 갔으면 merge가 다시 검증하므로 알리지 않고, 보드의 `schedule.merge`에서도 그 실패를 비운다.
  3. 계획자는 `edit_kanban_board`의 `recheck`로 판정 없이 끝난 검사를 다시 건다. 사람만 풀 수 있는 실패(`verdictNeedsUser`: 검증 모델 미선택, 사용 한도 소진, 로그인 거절)는 건너뛰고, 모두 그렇다면 `needs_user`로 거절한다. 계획자는 그때 사용자에게 무엇을 바꿀지(설정의 칸반 실행에서 검증자 모델이나 계정) 알린다. 사용자의 다시 확인은 지금처럼 모두를 다시 건다. 이제 지금 head의 판정 없는 Goal 전체 검증도 함께 다시 건다.
- 보드: `KanbanBoardView`의 `unjudgedOutcomes`에 `needsUser`를, 지금 head에서 판정 없이 끝난 Goal 전체 검증을 `goalCheck`로 더한다. 웹의 결과 목록은 계정 탓이면 계정을 바꾸거나 다시 로그인하라고 안내하고, Goal 전체 검증만 남았을 때도 "다시 확인" 단추를 보인다.
- 끝없이 돌지 않는 까닭: `checks_unjudged`는 계획자 라운드로 센다. 다시 건 검사가 또 판정 없이 끝나면 상황이 바뀌었다 돌아온 것이어서 라운드가 하나 늘고, 세 라운드가 넘으면 다른 루프 이유처럼 사용자를 기다린다(`plannerStalled`).
- 받아들인 것: 구독 경로는 429를 모두 요청 제한(`provider_rate_limited`)으로 분류하고 응답 본문을 남기지 않는다. 그래서 월 사용 한도로 거절된 429도 지나가는 실패로 보이고, 계획자가 한 번 다시 건다. 다시 실패하면 위 라운드 한도에서 멈춘다. 엔진 MCP와 `/board`의 `unjudgedOutcomes`는 아직 원인을 보이지 않는다.
- 버린 안: 판정 없는 검사를 루프가 일정 시간 뒤 저절로 다시 돌리기. 한도·로그인처럼 사람이 바꿔야 하는 실패에서 검증자 run만 쌓인다. 결과마다 확인 카드를 더하게 하기. 계획자가 실제로 하려던 우회로, 일이 실패한 것이 아닌데 보드와 Goal 브랜치에 빈 카드가 남는다.

## 진행 메모 앞에 캐시 지점을 둔다 (2026-12-08)

- 계기: 칸반 세션(`ecf8150c…`)이 토큰을 너무 많이 쓴다는 보고가 있었다. 응답별 사용량(`api_usage_responses`)으로 보면 메인 대화(Opus 5.5)는 캐시를 1,720만 토큰 쓰고 770만 토큰 읽었다. 한 run 안에서도 단계마다 정확히 38,242토큰(도구와 시스템 프롬프트)만 읽고, 대화 88K~97K는 매번 새로 썼다. 직전 단계가 써 둔 대화 캐시를 한 번도 읽지 못했다.
  - 진행 메모는 저장하지 않고 요청마다 끝에 사용자 메시지로 붙는다(`memory/progress-memo.ts`). Anthropic 요청은 마지막 사용자 블록에 캐시 지점을 찍으므로(`markLastUserBlock`), 지점이 메모 위에 찍혔다. 다음 단계에서는 그 자리에 모델의 답과 도구 결과가 오고 메모는 다시 끝으로 간다. 그래서 앞 요청이 남긴 캐시와 맞는 앞부분이 도구와 시스템 프롬프트뿐이었다.
  - 메모가 있는 스레드 13개는 캐시 쓰기 비율이 28%였고, 없는 스레드 76개는 5%였다. 같은 세션의 카드 중 메모를 쓴 C1-g1만 메인 대화처럼 72%를 썼다.
  - 1시간 캐시는 쓰기가 입력 단가의 2배, 읽기가 0.1배다. 이 세션의 Anthropic 비용(입력 기준 환산) 가운데 약 40%가 이 차이에서 나온 것으로 추정한다.
- 결정: 앱이 요청 끝에 그 요청에만 붙이는 사용자 메시지에 `perRequest: true`를 단다(`StoredUserMessage.perRequest`). 지금은 진행 메모가 유일하다. Anthropic 구독 요청은 끝에 이어진 그런 메시지를 뺀 대화의 마지막 사용자 블록에 지점을 찍고, 그 뒤에 메모를 붙인다. 메모는 도구 결과와 같은 사용자 턴에 들어가므로, 모델이 보는 내용과 순서는 그대로다.
  - 메모 자체는 캐시되지 않고 단계마다 입력 단가로 간다. 메모는 수천 토큰이라 대화를 2배로 다시 쓰는 것보다 훨씬 싸다.
  - OpenAI 구독과 호환 서버는 앞부분이 같으면 알아서 캐시하므로 바뀌는 것이 없다.
- 버린 안:
  - 메모를 시스템 프롬프트로 옮기기: 메모를 고칠 때마다 시스템 뒤의 대화 전체를 다시 쓴다. 메모가 끝에 있어야 하는 이유("진행 중인 run도 줄이고…", 2026-11-13)도 잃는다.
  - 마지막 사용자 메시지의 끝 블록 둘에 모두 지점 찍기: 메모가 블록 하나라는 우연에 기댄다.

## 서브에이전트는 모두 5분 캐시를 쓴다 (2026-12-08)

- 계기: 칸반 세션(`ecf8150c…`)의 토큰 사용을 줄일 방법을 견주었다. 카드 에이전트와 검증자는 이름 있는 helper처럼 1시간 캐시(`long`)를 썼다. 1시간 캐시 쓰기는 입력 단가의 2배, 5분 캐시 쓰기는 1.25배이고 읽기는 같다.
  - 일주일치 서브에이전트 응답(`api_usage_responses`)에서 한 스레드의 이웃 단계 사이 간격은 중앙값 5초, 99번째 백분위 139초였다. 4,529개 가운데 5분을 넘은 것은 9개였다.
  - 같은 응답을 5분 캐시로 다시 셈하면(출력은 입력 단가의 5배로 넣어) 비용이 Sonnet 5(대개 카드 에이전트)는 약 19%, Fable 5.2(대개 검증자)는 약 28%, 전체는 약 21% 준다. 5분을 넘긴 9번은 캐시를 다시 쓴 것으로 셈했다.
- 결정: 서브에이전트는 이름 있는 helper와 카드 에이전트까지 모두 `short`(5분)를 쓴다. 메인 대화는 사용자 답이 5분 뒤에 오는 일이 많아 그대로 `long`이다(2026-09 "메인 채팅 turn과 subagent는 `promptCache: \"long\"`"의 subagent 부분을 이것으로 바꾼다).
- 받아들인 것: 이름 있는 helper를 몇 분 뒤 다시 부르면 그 첫 요청은 캐시를 읽지 못한다. 서브에이전트는 run 안에서만 앞 요청에 이어 붙이므로(2026-11-08), 새 run의 첫 요청은 어차피 다시 계산한 대화를 보내 앞부분이 달라지는 일이 많았다.

## 압축할 때 최근 단계 앞의 추론을 한꺼번에 뺀다 (2026-12-08)

- 계기: 같은 토큰 비교에서, 카드 에이전트 run 8개를 다시 셈하면 압축할 때 옛 thinking을 빼는 것만으로 비용이 약 8% 줄었다. 카드 run은 155~203단계로 길고, 단계마다 남는 추론이 대화를 빨리 채워 압축이 잦았다.
  - 지금까지는 `leaveOutAt`을 넘으면 오래된 것부터 도구 출력과 그 단계의 추론을 필요한 만큼만 비웠다. 그래서 바로 뒤 단계들의 추론은 남았다가 몇 단계 뒤 다음 압축에서 빠졌다.
- 결정: 요청을 줄일 때(`compactEffect`가 `leaveOutAt`을 넘어 다시 계산할 때) run의 최근 단계(`recentRawSteps`, 10단계) 앞에 있는 추론은 모두 한꺼번에 뺀다. 그다음에 오래된 도구 출력부터 필요한 만큼 포인터로 바꾼다. 최근 단계의 추론은 지금처럼 둔다.
  - 캐시 비용이 늘지 않는다. 다시 계산하는 요청은 어차피 가장 오래된 비운 메시지부터 캐시를 새로 쓰고, 그 자리는 추론을 빼도 같은 곳이다. 추론이 빠진 메시지는 다시 바뀌지 않으므로 "메시지는 한 번만 바뀐다"는 규칙도 그대로다.
  - 남는 대화가 작아져 다음 압축까지 단계가 늘어난다.
- 받아들인 것: 모델은 10단계보다 오래된 단계에서 자기가 왜 그렇게 했는지의 추론 글을 다시 읽지 못한다. 한 일(도구 호출), 본 결과, 답한 글은 남는다.

## 서브에이전트 요청은 provider가 센 12만 토큰 아래에 둔다 (2026-12-08)

- 계기: 같은 토큰 비교에서 카드 에이전트의 요청은 실제로 17만~18.5만 토큰까지 자랐다. `leaveOutAt`(200K 창에서 110K)은 우리 추정으로 센 메시지에만 걸리고, 시스템 프롬프트, 도구 정의, tokenizer 차이는 `inputCeiling`(창 − 답할 자리, 약 183K)에서만 뺀다. 그래서 요청은 거의 창 끝까지 자랐다. 서브에이전트는 단계가 몇 초 간격으로 이어지고 단계마다 요청 전체를 다시 보내므로, 큰 요청은 단계마다 그만큼 캐시 읽기를 낸다.
  - run 8개를 실제 요청 상한 120K로 다시 셈하면 비용이 약 9% 준다. 압축은 24번에서 54번으로 는다.
- 결정(사용자, 2026-12-08, "나머지 A,B,D,E 동의"): 서브에이전트(이름 있는 helper, 카드 에이전트, 검증자)는 `subagentBudgetFor`를 쓴다. `inputCeiling`을 `min(창 − 답할 자리, 120,000)`(`subagentInputTokens`)으로 낮춘다. provider가 요청을 한 번 센 뒤로는 기존 규칙(`withOverhead`)대로 메시지 기준선이 `inputCeiling − 추정 밖 토큰`으로 내려가, 요청 전체가 12만 아래에 머문다. 줄일 때는 지금처럼 그 기준선의 절반까지 내린다.
  - 메인 대화는 그대로 둔다. 사용자 답 사이가 길어 1시간 캐시를 쓰고, 단계 수도 카드 run보다 훨씬 적어 같은 셈이 맞지 않는다.
- 받아들인 것:
  - 압축이 두 배쯤 잦아져 모델이 예전 작업 내용을 더 일찍 잊는다. 최근 10단계와 run을 시작한 메시지는 지금처럼 늘 남는다.
  - run의 첫 요청은 provider가 센 값이 없어 추정만으로 `leaveOutAt`을 쓴다. 다시 이어지는 카드 에이전트의 첫 요청은 12만을 넘을 수 있고, 두 번째 요청에서 줄인다.

## 서브에이전트에게 아는 읽기를 한 단계에 묶어 부르게 한다 (2026-12-08)

- 계기: 같은 토큰 비교에서 서브에이전트는 단계마다 도구를 거의 하나씩만 불렀다. 12월에 돈 서브에이전트 스레드 262개의 단계 27,927개를 보면 단계당 호출이 1.11개이고 93%가 호출 하나였다. 읽기만 하는 단계 13,312개도 90%가 호출 하나였다. 단계마다 대화 전체를 다시 보내므로 단계 수가 곧 캐시 읽기 양이다.
  - 카드 run 8개에서 이웃한 읽기 단계를 둘씩 묶었다고 셈하면 비용이 최대 약 13% 준다. 모델이 지침을 다 따른다고 친 최댓값이다.
- 결정(사용자, 2026-12-08, "나머지 A,B,D,E 동의"): 서브에이전트 공통 지침(`childInstructions`)에 한 줄을 더한다. "단계마다 대화 전체를 다시 보낸다. 읽을 것을 여럿 이미 알면(파일, 검색, MCP 읽기) 한 단계에 함께 불러라." 구독 요청은 이미 여러 호출을 한 단계에 받고(`parallel_tool_calls`), 루프는 한 단계의 호출을 함께 돌린다.
- 확인할 것: 지침이 실제로 단계를 줄였는지는 위 두 수치(단계당 호출, 읽기 단계 중 호출 하나인 비율)를 다음 칸반 run에서 다시 재어 본다.

## 큰 MCP 결과는 저장하고 앞뒤와 개요만 보낸다 (2026-12-08)

- 계기: 같은 토큰 비교에서 카드 에이전트의 큰 도구 결과는 대개 Figma MCP였다. `get_design_context` 결과 69개 가운데 51개가 상한 60,000자에서 잘렸다. 잘린 결과의 원래 길이는 중앙값 약 105,000자, 90번째 백분위 약 201,000자, 가장 긴 것은 약 300만 자였다. 잘린 뒷부분은 어디에도 없어 다시 읽을 수 없었고, 앞 60,000자는 단계마다 대화에 실려 캐시 읽기를 냈다.
  - 결과가 글 부분 여럿이면 부분 목록을 JSON으로 감싸 보냈다. 줄바꿈과 따옴표가 이스케이프되어 글이 더 길어지고 읽기도 어려웠다.
- 결정(사용자, 2026-12-08, "C도 이방향으로는 동의해"):
  - 글로만 된 결과는 부분을 빈 줄로 이어 한 글로 둔다(`contentOf`).
  - 저장하는 상한을 200,000자(`maxMcpResultCharacters`)로 올린다. 이 상한은 저장할 길이만 정한다.
  - 기억 node로 기록된 MCP 결과가 20,000자(`mcpPreviewCharacters`)를 넘으면, 모델에는 요청 때 앞 6,000자, 끝 1,500자, 결과 전체의 개요를 보낸다(`textPreview`). 개요는 `id`나 `data-node-id`가 있는 요소와 코드의 `function`을 깊이대로 적고, 각각 `read_tool_result`로 읽을 offset을 단다. 저장된 대화는 바꾸지 않는다.
  - `read_tool_result`에 `search`를 더한다. 저장된 결과에서 글자 그대로(대소문자 없이) 찾아 맞은 곳의 offset과 그 줄을 20개씩 준다. 개요에 없는 깊은 요소도 id나 이름으로 찾게 된다.
  - 실제 결과로 재면 `get_metadata` 54,521자는 12,774자로, `get_design_context` 59,308자는 9,803자로 준다.
- 버린 것: 큰 결과를 모델로 요약하는 것. 요약은 단계마다 모델 호출 하나와 지연을 더하고, 디자인 값(색, 간격, id)을 빼먹거나 바꿔 적을 수 있다. 원문을 저장해 두고 offset과 검색으로 필요한 곳만 읽게 하면 값이 원문 그대로 온다.
- 받아들인 것:
  - 아직 node로 기록되지 않은 결과는 다시 읽을 곳이 없어 200,000자까지 그대로 보낸다. 상한이 60,000자였을 때보다 그 한 요청은 커질 수 있다.
  - 개요를 만드는 규칙은 Figma의 모양(요소마다 id와 이름)에 맞췄다. 그런 요소가 없는 글은 앞과 끝만 보내고, 나머지는 offset과 검색으로 읽는다.
- 남은 것: 그림이 섞인 결과(`get_screenshot`, 그림이 든 `get_design_context`)는 아직 부분 목록을 JSON으로 감싸 base64 그대로 보낸다. 그림으로 넘기는 일은 따로 정한다.

## MCP 결과의 이미지는 업로드로 저장해 이미지로 보낸다 (2026-12-08)

- 계기: 저장된 대화에서 우리 MCP 서버의 `get_screenshot` 호출은 119번이었다(paper 48, figma-local 10, Figma-Desktop 61).
  - 이미지 데이터를 돌려준 95번 가운데 64번은 60,000자에서 잘려 이미지가 깨졌다. 나머지 31번도 이미지가 아니라 base64 글로 갔다. 어느 쪽이든 모델은 이미지를 보지 못하고 글값만 냈다. base64 60,000자는 4자에 1토큰으로 낙관해도 15,000토큰이다.
  - 나머지 24번은 Figma-Desktop이 데이터 대신 짧게 사는 이미지 주소를 준 경우다. 모델은 이 주소를 열지 못한다. Figma-Desktop 61번 가운데 39번은 `enableBase64Response`를 켜서 데이터를 받았다.
  - 이미지로 보내면 Claude 5에서 (가로÷28)×(세로÷28) 토큰이다. 업로드 파이프라인이 이미 줄이는 긴 변 2048px로 실제 스크린샷을 재면 중앙값 740, 90번째 백분위 2,132, 최대 3,960토큰이다.
- 결정(사용자, 2026-12-08, "base54로나오는건 이미지로 넘기게 하는게 맞는듯", "ㅇㅋ 그리해도될듯"):
  - MCP 결과의 data 이미지는 업로드 저장소에 저장하고, 결과 안의 이미지를 `/api/attachments/<id>` URL로 바꾼다(`keptImages`). 이미지 MIME 타입의 내장 리소스(`blob`)도 이미지로 본다. 저장이 거절된 이미지(SVG 등)는 보여 줄 수 없다는 한 줄 글이 된다.
  - 대화에는 URL만 남고, 요청마다 `modelImagesHook`이 사용자가 올린 이미지와 같이 sharp로 줄인 data 이미지로 바꿔 보낸다. 카드 에이전트와 서브에이전트에도 이 hook을 더했다. 기록기는 결과 node에 이미지를 묶어(`picturesIn`) 시작할 때의 고아 삭제가 지우지 않게 한다.
  - Anthropic 구독 요청은 이미지가 든 결과를 `tool_result.content`의 text·image 블록으로, ChatGPT 구독 요청은 `function_call_output.output`의 `input_text`·`input_image` 배열로 보낸다. OpenAI 호환 경로는 전부터 결과 뒤 사용자 메시지에 이미지를 붙인다. 이미지가 없는 결과는 전과 같은 글이다.
  - 오래된 이미지는 다른 도구 결과와 같이 압축이 기록된 결과를 `read_evidence` 안내로 바꿀 때 빠진다.
  - MCP 지침에 한 줄을 더했다. 주소로만 받은 이미지는 내려받아도 볼 수 없으니, 이미지를 부를 때 도구의 인자에서 이미지 데이터를 결과에 담는 옵션(base64·inline 같은 이름)을 찾아 켜라는 내용이다. 그런 옵션이 없으면 주소나 이름으로 짐작해 설명하지 말고 보지 못했다고 사용자에게 말하게 한다. Figma는 자기 옵션(`enableBase64Response`)으로 한 번의 호출 안에서 그림을 준다.
- 버린 것:
  - 결과의 이미지 주소를 앱이 받아 오는 것, figma.com 주소를 코드에 박는 것, 주소를 받아 저장하는 도구, 별도 워크플로. 사용자는 잘못되거나 의도하지 않은 동작을 하기 쉽다고 봤다("피그마를 위한 주소를 바로 저장하기 같은 도구는 더 위험해보여서"). 서버 자신의 옵션으로 한 호출 안에서 끝나는 쪽을 골랐다.
  - sharp로 더 줄이는 것. 90번째 백분위 기준 2,132토큰이 1568px에서 1,960, 1280px에서 1,564로 줄 뿐이고, 디자인 스크린샷은 작은 글자를 읽을 수 있어야 한다. 더 자세히 봐야 하면 Figma는 노드를 지정해 다시 찍는다.
  - 저장만 해 두고 첫 전달에서는 "보기" 도구로 보게 하는 것. 모델은 보려고 부른 것이라 바로 한 단계를 더 부르고, 단계마다 대화 전체를 다시 보낸다.
- 받아들인 것:
  - ChatGPT 구독 요청의 `function_call_output` 이미지 배열은 실제 endpoint에서 확인하지 않았다. 거절되면 OpenAI 호환 경로처럼 결과 뒤 사용자 메시지에 이미지를 붙인다.
  - 압축이 빼 버린 이미지는 `read_evidence`나 `read_tool_result`로 다시 읽어도 URL 글만 나온다. 다시 보려면 그 도구를 다시 부른다.
  - 도구 결과 화면은 이미지를 `[image]`로 적는다. 이미지를 보여 주는 일은 따로 한다.

## lazy 도구는 이름으로 부르면 discovery 없이 돈다 (2026-12-09)

- 계기: 서브에이전트가 `read_outside_file`을 discovery 없이 부르면 `Error: Tool 'read_outside_file' must be discovered first. Call __lazy__tool__discovery__ ...`를 받고, discovery를 부른 뒤 같은 호출을 다시 했다. 한 번 읽는 데 세 단계가 든다.
  - 이 거절은 TanStack `LazyToolManager`를 옮기면서 같이 왔다. 위 "드물게 쓰는 도구 네 개도 lazy로" 결정은 이것을 "한 번 더 왕복할 뿐"으로 받아들였다.
  - 실사용 기록에서 discovery 호출 15번에 discovery 없이 부른 오류가 6번이었다("첫 요청 오버헤드" 결정). 모델은 이름을 discovery 설명, 시스템 프롬프트(`write_outside_file`·`delete_outside_file`·`resume_subagent`), skill 안내(global skill 파일은 `read_outside_file`)에서 이미 안다.
  - 자식 run은 대화가 따로라 부모가 discover한 도구를 이어받지 않는다. 부모가 task에 그 도구 이름을 적으면 자식은 처음부터 이 거절을 받는다. worker 경로는 도구를 처음부터 모두 열었으므로, 이 어색함은 Effect AI 마이그레이션 때 서브에이전트와 Goal run에 들어왔다.
- 결정(사용자, 2026-12-09, "ㅇㅇ"): run이 가진 lazy 도구를 정확한 이름으로 부르면 그 호출을 discovery로 보고 돌린다(`tools/discovery.ts`의 `find`).
  - 거절은 아무것도 지키지 않았다. lazy 도구는 이미 그 run에 허용된 도구이고(`childRunTools`·`cardToolNames`로 거른 뒤), 승인·자동 검토·plan·hook은 lookup 뒤 `admission`에서 이름으로 그대로 걸린다. lazy의 목적은 schema 토큰을 아끼는 것이지 접근을 막는 것이 아니다.
  - 그 호출은 그 도구를 연다. 다음 step부터 설명·schema가 요청에 붙고, history에서도 assistant tool call의 lazy 도구 이름을 찾은 것으로 세어 다음 run에도 붙는다.
  - schema 없이 짐작한 인자가 틀리면 지금처럼 `invalid_input`이 schema 기준 오류를 돌려주고, 다음 step에는 schema가 붙어 있다.
  - `ToolLookup`은 `Option<RunTool>`이 되고 `tool_not_discovered` 거절 코드는 없어졌다.
- 그대로 둔 것: discovery 도구와 그 설명("before using them"), 스크립트 모델이 lazy 도구를 먼저 discover하는 동작. 설명을 바꾸면 모든 요청 golden과 모델의 선택이 함께 바뀌므로 따로 정한다.
- 버린 것: 오류에 schema를 붙이는 것만 하는 안(왕복이 하나 남는다), 프롬프트가 이름을 말하는 lazy 도구를 eager로 되돌리는 안(줄인 토큰을 다시 쓰고, 다른 lazy 도구의 거절은 남는다).
- 받아들인 것: 모르는 이름은 지금처럼 `unknown_tool`이다. 마이그레이션 문서의 "미등록 이름을 등록된 도구 이름으로 우회 매핑하지 않는다"는 그대로다. 이번 변경은 run에 등록된 lazy 도구를 정확한 이름으로 부른 경우만 받는다.

## 보드 에이전트 패널은 자식 run을 따라 읽는다 (2026-12-09)

- 계기: 사용자가 Goal의 서브에이전트(카드 에이전트)는 도구 호출이 일반 채팅보다 많이 느리다고 했다. span(약 1시간)과 앱 DB(3일)로 재 보니 엔진의 실행은 느리지 않았다. 카드 실행 단계 p50은 4.8초(그중 모델 3.8초), 채팅은 23초였고, 도구 실행과 hook은 수십 ms였다. 느리게 보인 것은 화면이다.
  - 채팅은 ACP 브리지가 도구 호출을 모델이 내는 대로 보낸다.
  - 카드 에이전트 패널은 단계가 끝나 저장된 뒤에야 `subagent-progress`(1초 묶음)를 받고 대화 기록 페이지를 다시 읽었다. 도구는 끝난 뒤에, 단계 단위로 묶여 나타났고, 오래 걸리는 명령은 끝날 때까지 보이지 않았다.
- 결정(사용자, 2026-12-09, "재대로 고치는게 맞다고봐"): 패널이 메인 채팅처럼 자식 run의 이벤트를 따라 읽는다. 알림을 더 자주 보내고 기록을 다시 읽는 안은 고르지 않았다.
  - `Subagents`가 자식 run마다 AG-UI 이벤트를 메모리 run 로그(`memoryRunLogs`, 채팅의 것과 같은 모양)에 남긴다. 로그가 이벤트를 받지 못해도 자식은 멈추지 않는다.
  - `GET …/subagents/:subagent`의 `SubagentTranscript`에 `activeRun`(채팅 스냅샷과 같은 `{ runId } | null`)을 더했다. `GET …/subagents/:subagent/runs/:run/events?after=`가 그 run을 채팅의 `join`과 같은 `RunEvents` SSE로 준다. 404 `subagent_not_found`·`run_not_found`(그 자식의 run이 아님), 400 `invalid_stream_offset`.
  - 저장된 단계의 화면 메시지 id는 그 단계 이벤트(`TEXT_MESSAGE_*`, `TOOL_CALL_START`의 `parentMessageId`)의 messageId와 같다. 단계마다 새 id라 단계 하나가 화면 메시지 하나다(`chat-state/display-messages.ts`). 따라 읽는 쪽은 저장본이 오면 같은 id의 메시지를 바꿔 끼운다.
- 받아들인 것: 로그는 이 프로세스의 메모리에만 있다. 재시작 전의 run은 스트림이 바로 `run_events_unavailable`로 끝나고, 화면은 저장된 대화로 그 run을 본다. 끝난 run의 로그는 채팅처럼 5분 남는다.
- API는 더하기만 했다. `activeRun`을 모르는 포크는 그 필드를 무시하고 전처럼 단계마다 다시 읽는다.

## 저장하고 주고받는 JSON은 케이스를 `type`으로 부른다 (2026-12-10)

- 계기: 2026-10-21 "판별 키가 다른 도메인 유니온도 `_tag`로 통일한다" 뒤로 앱의 태그 유니온이 `_tag` 그대로 SQLite JSON·`config.json`·improvements `index.json`과 HTTP API에 나갔다. `_tag`는 Effect 헬퍼를 위한 앱 안의 규칙인데(2026-11-09 "모델에게 보내고 받는 형식은 `_tag`를 쓰지 않는다"), 저장 형식이 그 규칙에 묶였다.
- 사용자 결정: 앱이 저장하는 유니온의 JSON은 케이스를 `type` 키 하나로 부른다. 유니온마다 다른 키(`kind`·`reason`·`state` 등)를 고르는 안도 봤지만, 그 이름이 이미 케이스의 필드인 곳이 많아(`CardFailure.Worktree.reason`, `GoalMergeState.Stopped.reason`, `BackgroundEnd.kind`) 하나로 통일했다. 저장되는 유니온 중 `type` 필드를 가진 케이스는 없다.
- 앱 안의 값은 그대로 `_tag`다. 저장되는 유니온은 `JsonTaggedUnion`(`json-tagged-union.ts`)으로 정의한다. 케이스마다 `Schema.encodeKeys({ _tag: "type" })`를 씌운 `Schema.TaggedUnion`이라 `cases.X.make`·`guards`·`isAnyOf`·`match`는 그대로 쓰고, 인코딩만 `{"type":"Worktree","reason":"GitFailed"}`가 된다. 이름이 붙은 키는 제자리에 있어, 텍스트로 비교하는 저장값(아티팩트 locator, 재승인 payload, `kind_json`, deferred 재기록)의 키 순서도 그대로다.
  - 대상: `CardAttemptOutcome`·`CardFailure`·`VerdictFailure`·`CardHoldReason`·`KanbanStorageReason`, `GoalMergeState`, `DecisionKind`·`DecisionAnswer`, `UserChange`, `BoardAuthor`, `ApprovalRequester`·`RelayedApprovalOutcome`, `ArtifactLocator`, `AttemptFailureReason`, task 알림(`BackgroundTaskEnd`·`TaskStatusChange`, `jsonTagged`), `HandoffState`, `GoalExecutionErrorReason`, `GpuCheck`, `ItemInterpretation`.
  - 유니온의 케이스가 아닌 구조체(`AssignmentHold`, `BoardCall`, `GoalExecutionPayload`, `GoalExecutionSuccess`)는 `jsonLabeled`로 태그를 JSON에서 뺀다. 읽을 때 채운다.
  - Effect 자신의 인코딩은 그대로 `_tag`다: Exit·Cause, tagged error의 이름, `StoredWorkflowResult`(effect/workflow의 `Complete`·`Suspended`를 따른 것).
- 같은 스키마가 HTTP API로도 나가므로 API에서도 이 유니온들은 `type`이다(apps/agent 브라우저는 같은 스키마로 디코드해서 바뀌는 것이 없다). T3 포크는 이 형식에 맞춰 함께 바뀐다. 저장되지 않는 API 유니온(명령 본문 등)은 이번에 바꾸지 않았다.
- 스키마를 거치지 않던 곳도 고쳤다.
  - owner 워크플로 엔진은 payload를 앱의 값 그대로 저장했다. 이제 워크플로의 payload 스키마로 인코딩해 저장하고, 실행할 때 디코드한다. 읽는 쪽은 원래 스키마로 디코드했다. `OwnerWorkflowAdmission.admit`은 워크플로 이름 대신 워크플로를 받는다.
  - Work Trace의 실행 이벤트와 task 알림의 `detail`에 넣는 실패는 `AttemptFailure`로 인코딩해서 넣는다. 그래서 모델이 보는 알림의 `detail`에도 `_tag`가 없다.
  - 알림을 지울 때 쓰는 SQL은 `$.type`을 읽는다. ACP 브리지는 판단 답을 스키마로 인코딩해 보낸다.
- 마이그레이션(`typeKeysMigration`, `migrateTypeKeys`): 위 유니온이 저장되는 열마다 `_tag` 값이 그 유니온의 케이스면 `type`으로 바꾸고, 홀로 선 구조체의 태그는 지운다. 케이스 이름 목록은 이 마이그레이션 안에 고정했다. 워크플로 실행·deferred는 워크플로 이름별로 그 워크플로의 유니온만 본다.
  - `workflow_state_revisions`는 수정 금지 트리거를 이 단계에서만 내렸다가 다시 건다(goal history 마이그레이션의 선례). 읽을 때 옛 형식을 바꾸는 안은 핵심 스키마에 옛 디코딩을 남겨서 고르지 않았다.
  - 이 단계보다 앞선 JS 단계(TanStack 행, 0.0.17 판단 요청, 보드 변경 기록)는 지금의 스키마로 옛 행을 읽는다. 그래서 그 단계들도 읽기 전에 같은 변환(`moveTagsInText`)을 거친다.
  - `config.json`의 `gpuCheck`는 0.0.17의 `status` 형식처럼 `_tag` 형식도 읽고 처음 읽을 때 다시 쓴다. improvements `index.json`은 `_tag` 형식도 읽고, 다음 스캔이 새 형식으로 쓴다.

## HTTP API의 나머지 유니온도 케이스를 `type`으로 부른다 (2026-12-11)

- 계기: 2026-12-10 결정은 저장되는 유니온만 `type`으로 옮겨서, 한 HTTP API 안에 `type`과 `_tag`가 섞였다. 명령 본문과 상태 뷰는 그대로 `_tag`였다.
- 사용자 결정: 앱 API가 주고받는 나머지 태그 유니온과 케이스 구조체도 `JsonTaggedUnion`·`jsonTagged`로 정의해 JSON에서는 `type`으로 부른다.
  - 명령 본문: `SessionChange`, `KanbanCommand`·`ProjectKanbanCommand`·`KanbanSettingsCommand`, `ExternalAgentCommand`, `McpCommand`, `ReportDeliveryCommand`, Kagi·임베딩·이미지 설정, 임포트·스캔 명령.
  - 상태 뷰: `ProviderAuthState`·`AuthConnection`·`ProviderConnection`, `LoginState`, `SubscriptionAccountsView`·`CompatibleAccountsView`, `SubscriptionQuotaStatus`, `ScanState`, `ImportActivity`, `ModelDownload`·`EmbedderRuntime`, `ServerState`, `LinkState`·`TrustState`, `LoopHealth`, `WorkflowExecutionState`, 칸반 `DecisionState`, `AuthSummary`.
  - 큐와 보드: 큐 `ItemState`·`Delivery`·`Edit`, `BoardEdit`·`BoardIntent`와 그 결과, `OutcomeStatus`, `PlanDependencyIssue`, 대기 알림·`WaitingApproval`, `SubagentMessageSent`, `LifecycleResult`, `BundleEvent`·`ReportDeliveryResult`, `FolderPick`, MCP 서버 설정(`McpServerConfig`·`EditorMcpServer`).
- apps/agent 브라우저는 HttpApi 클라이언트가 같은 스키마로 인코딩하고 디코드해서 바뀌는 것이 없다. ACP 브리지(`acp/app-api.ts`)는 본문을 손으로 만들지 않고 공유 스키마로 인코딩해 보내고, 응답에 쓰는 자기 구조체도 `type`으로 읽는다. T3 포크는 함께 바뀐다.
- 저장되지 않으므로 마이그레이션은 없다. MCP 서버의 신뢰 지문(`fingerprintOf`)은 지금처럼 `McpServerConfig`의 앱 안 값(`_tag` 형식)을 해시한다. 인코딩된 형식을 해시하면 이미 신뢰한 서버의 지문이 모두 바뀌어 다시 신뢰를 물어야 한다.
- JSON으로 나가지 않는 유니온은 그대로다: 워커와 주고받는 `LoadEvent`·`RerankLoadEvent`·`OwnerCommand`, 도구 안의 `TextFileRejectedReason`, `GoalExecutionSideEffectState`.

## 릴리스 바이너리는 손으로만 빌드한다 (2026-12-11)

- `Release binaries`(`.github/workflows/release.yml`)는 릴리스 발행으로 저절로 돌지 않고 `workflow_dispatch`로만 돈다. 사용자가 정했다. 릴리스가 macOS 러너를 저절로 잡으면, 같은 계정의 t3code 포크 릴리스가 러너를 받지 못하는 때가 있다고 봤다.
- 무엇을 빌드할지는 "Use workflow from"에서 고른다. 태그를 고르면 그 태그를 버전으로 빌드해 그 릴리스에 올린다. 릴리스가 없는 태그면 빌드 전에 멈추고, pre-release면 prerelease 채널로 빌드한다. 브랜치를 고르면 `0.0.0-dev`로 빌드해 workflow artifact로만 남긴다.
- 그래서 릴리스는 두 단계가 된다: 발행한 뒤 그 태그로 워크플로를 실행한다. `release-without-checks.yml`은 그대로다.
- 같은 날 릴리스 스모크의 acp 검사도 고쳤다(#53). 검사가 stdin을 바로 닫아서, acp가 initialize의 답을 쓰기 전에 끝났다. 0.2.0에 바이너리가 없는 이유가 이것이다.

## 엔진 MCP 창구가 기억의 원문과 출처도 읽는다 (2026-12-12)

- 계기: 여러 에이전트에게 같은 기억 질문 여섯 개를 시켜 봤다. MCP로 `find_memory`만 쓴 에이전트 셋 가운데 둘은 답의 숫자와 사유 코드가 snippet이 잘린 뒤에 있어 찾지 못했고, 찾은 하나는 같은 질문을 다섯 번 다르게 찾았다. 엔진 안의 대화는 두 번 찾고 `read_evidence`로 원문을 읽어 찾았다. 창구의 `find_memory`는 엔진 도구와 달리 reranker도 쓰지 않았다.
- 결정 (사용자, 2026-12-12): 엔진 내장 도구를 모두 살펴 MCP 클라이언트에게 필요한 것을 창구에 더한다.
  - 더한다: `read_evidence`, `trace_evidence`. 엔진 도구와 같은 이름·설명·입력에 `folder`만 더하고, 그 폴더의 프로젝트 노드만 읽는다(`crossProject: false`, 링크한 대화 없음). BTW가 받는 실행에 묶이지 않은 읽기 묶음(`find_memory`·`read_evidence`·`trace_evidence`, 2026-10-12)과 같다.
  - 맞춘다: 창구의 `find_memory`도 `rerank: true`로 찾고, 엔진 도구의 답 읽는 법(`supersededBy`, `latest`, `degraded`)을 설명에 싣는다. 다른 에이전트도 사용자를 대신해 찾는 것이라 배경 해석처럼 fused 순서로 둘 이유가 없다.
  - 내놓지 않는다:
    - `read_tool_result`: 부른 run의 대화에 저장된 도구 결과를 읽는다. MCP 클라이언트에게는 엔진 대화가 없고, 기억에 남은 도구 결과 노드는 `read_evidence`로 쪽마다 읽는다.
    - 파일·셸·웹·Kagi·스킬·코드 도구: 다른 에이전트는 자기 하네스에 같은 도구가 있다.
    - Goal·Plan을 쓰는 계획자 도구(`start_new_goal`, `update_plan` 등), 칸반 도구(`read_kanban_board`, `edit_kanban_board`, `record_card_verdict`): 자기 대화의 Goal을 다루는 도구다. 사람이 보드에서 하는 일은 이미 보드 도구 넷이 한다(2026-12-07).
    - 서브에이전트·백그라운드·위임·알림·리포트 증거·메모·프로젝트 명령과 용어 도구: 모두 run이나 그 대화에 묶여 있다.

## ACP HTTP MCP 광고·에디터 지침 전달과 도구 스키마 경량화 (2026-12-13)

- 계기:
  1. T3 포크가 업스트림 리베이스 이후 `acceptsHttpMcpServers`가 없는 ACP 에이전트에 대해 `MCP servers skipped: context-agent` 경고를 내보냈고, 엔진이 이미 HTTP MCP를 지원하는데도 브리지가 `mcpCapabilities.http`를 알리지 않아 다른 HTTP MCP 서버까지 건너뛰는 문제가 생겼다.
  2. T3가 `session/prompt`에 감싸 보내는 `<t3_code_instructions>`를 `agent-bridge.ts`의 `unwrapUserRequest`가 사용자 노드 오염을 막으려고 벗기면서 지침 자체까지 버려져, `context-agent` 스레드가 `delegate_task`·`orchestrator_capabilities` 등 `t3-code` 위임 규칙을 모른 채 동작했다.
  3. `edit_goal`·`edit_plan`·`change_goal_board` 스키마가 `Schema.NonEmptyArray`의 `prefixItems`+`items` 중복과 반복 필드 인라인 때문에 과도하게 커져(예: `edit_goal` 6.8KB, `change_goal_board` 5.9KB) T3의 8KB `MAX_PROXY_SCHEMA_BYTES` 예산 및 컨텍스트 오버헤드에 부담을 주었다.
- 결정:
  1. `agent-bridge.ts`의 `initialize`가 `mcpCapabilities: { http: true, sse: false }`를 알린다. T3 포크의 `makeContextAgentAcpRuntime`이 `context-agent` 자신의 엔트리만 제외(`withoutEngineMcp`)하므로 자기 루프 없이 사용자 HTTP MCP 서버를 받는다.
  2. `agent-bridge.ts`는 `<t3_code_instructions>`·`<t3_code_orchestration_instructions>` 본문을 `BridgeSession`에 보관해 `RunInput.forwardedProps.editorInstructions`로 전달하고, `AgentChat`이 세션 메모리에 유지해 `standingPrompts`에 포함한다. `user` 노드는 기존처럼 `<user_request>` 본문만 저장한다.
  3. `Match.discriminatorsExhaustive("action")`의 리터럴 분기는 유지한 채 `EditGoal`·`EditPlan`의 `Schema.NonEmptyArray`를 `Schema.Array(...).pipe(Schema.check(Schema.isMinLength(1)))`로 바꾸어 `prefixItems` 중복을 제거하고, `GoalList`·`CardStatus`·`CardPatch`·`CardName`·`GoalName`·`CardCriteria`·`CardDependsOn`·`CardBoundaries`·`CardRequiredEvidence`·`CardHumanDecision`에 `$defs` `identifier`를 붙여 반복 JSON Schema를 줄였다.

## 기억 검색의 도구 출력 잠식과 청크 리랭크 보정 (2026-12-15)

실제 세션에서 `find_memory`가 근거 진술 대신 `tool_call`/`tool_result` 출력과 무관한 형제 도구 호출을 상위에 돌려주는 원인을 진단하고 검색·그래프·자동 리드 계층을 보정했다.

- **자기참조 기억 도구 에코 억제**: `find_memory`·`read_evidence`·`trace_evidence`·`read_tool_result`(직접 이름과 `*__<name>` MCP 접두어 모두 포함)는 과거 검색 질의와 인용 문구가 본문·인자에 반복 포함되어 벡터·텍스트 시드를 독점한다. `nodes` 원본은 감사 추적용으로 보존한 채 `memoryGraphRepairVersion`을 `4`로 올리고, `Nodes.append`, `imports/bulk.ts`, `MemoryGraphMaintenance.repairNode`에서 해당 호출·결과를 `memory_graph_suppressed_nodes`(`reason = 'memory_tool_echo'`)로 격리했다.
- **형제 도구 지그재그 및 `next` 연쇄 차단**: `Graph.traverse`가 `calls(in) -> calls(out)`으로 같은 턴의 무관한 형제 도구 호출로 퍼지거나 `next` 간선(`weight 0.6`)을 타고 인접 `tool_call`/`tool_result`로 진입하던 경로를 `allowsTraversalHop`과 `adjacent` 필터로 막고, `MemorySearch.orderedVisits`에서 직접 시드 및 비-도구 진술을 그래프 확장 도구 노드보다 우선 배치했다.
- **리랭크·식별자 판정·청크 정렬 보정**: `namesSomethingExactly`가 산문 다어절 질의를 정확 식별자 질의로 오인하지 않도록 식별자 비율을 검사하고(`terms.length - exactCount <= 3`), `locateMatchWindow`로 긴 노드의 질의 일치 구간을 찾아 리랭커 패시지와 lexical `snippet`/`matchedSpan`이 앞부분 `headWindow`에 갇히지 않게 했다. 또한 비-정확 질의 리랭크에서 진술이 도구 출력에 밀리지 않도록 `rerankTier`를 적용했다.
- **대체된 메모 제외 및 스키마 호환성**: `agent/chat.ts`의 `retrievalAppendix`·`externalMemoryLeads`에서 `replacedBy !== null`인 과거 진행 메모를 걸러냈으며, 실행 중인 `0.5.2` 바이너리·`context-agent-cli`와 호환되도록 `embeddedKinds`(`user`, `assistant`, `topic`)와 SQLite 마이그레이션 스키마는 변경하지 않았다. `eval:recall`("vector(cpu file) + trigram + morph") 기준 `decisions` 27/32 (MRR 0.887), `technical` 20/27 (MRR 0.778)으로 회귀 없이 유지됨을 확인했다.

## ONNX 워커 콜드 로드 중 `worker.terminate()` `SIGABRT` 차단과 CLI 질의 임베딩 예산 분리 (2026-12-15)

단발성 `context-agent-cli find-memory`를 콜드 캐시·고부하 상태에서 실행할 때 `libc++abi: terminating due to uncaught exception of type Napi::Error:`(`exit 134`)로 프로세스가 비정상 종료하고, 정상 종료 시에도 CLI가 항상 `"degraded": ["vector"]`를 보고하던 원인을 진단해 수정했다.

- **원인**:
  1. `config.json`이 `embeddingDevice: "gpu"`인 저장소에서 `readOnlyMemoryLayer`가 선택하는 `Embedder.localFile("gpu")`는 GPU 충돌을 피하려고 517 MB `model_fp16` ONNX 모델을 CPU에서 콜드 로드한다(유휴 상태 실측 ~3.15 s).
  2. 이 시간이 서버 기준 `queryEmbedWait`(2 s)를 매번 넘어 `MemorySearch`가 임베딩 요청을 중단하고, 검색 직후 CLI가 Scope를 닫으면 `@effect/platform-node`의 `NodeWorker.layer`가 5초 유예 후 `worker.terminate()`를 호출해 `onnxruntime-node` C++ `loadModel` 스레드 종료 중 `Napi::Error` `SIGABRT`를 유발했다(추론 경로는 `5b724e87`로 보호돼 있었으나 적재 경로는 비보호 상태).
- **결정**:
  1. **`onnxWorkerLayer` (`src/memory/onnx-worker.ts`)**: `Embedder`와 `Reranker` 워커에 한해 5초 뒤 `worker.terminate()`를 날리는 기본 `NodeWorker.layer` 대신 `[1]` 종료 신호 후 실제 `exit`까지 기다리는 전용 `WorkerPlatform`을 사용한다.
  2. **워커 적재/해제 안전화**: `embed-worker.ts`·`rerank-worker.ts`에서 warm-up 추론을 `Effect.uninterruptible`, 초기 적재와 finalizer 등록을 `Effect.uninterruptibleMask`로 묶고(`onExit`로 부분 적재 모델 정리), Scope 종료 후 `process.exit(0)`으로 잔여 소켓 핸들을 닫아 워커가 정합성 있게 끝나도록 했다. `Embedder.modelWorker`는 초기 적재를 워커 자체 Scope에 포크해 개별 요청 타임아웃으로 진행 중인 적재를 끊지 않고 다음 요청이 이어받게 했다.
  3. **CLI 전용 예산 분리 (`SearchTuning.queryEmbedWait`, `cliQueryEmbedWait = 15s`)**: 서버의 2초 지연 제한은 그대로 둔 채 `readOnlyMemoryLayer` 기본 튜닝에 15초를 두어 단발성 CLI에서도 첫 호출부터 벡터 채널이 참여하도록 했다.

## 기억 검색·그래프·CLI 읽기 전용 계층 보완 (2026-12-15)

내부 리뷰에서 발견된 회상 탈락·그래프 상태 충돌·유지보수 드레인·CLI 읽기 전용 계층 누수를 함께 보완했다.

- **CLI `attachOwners` 연결 및 지연 핸들 해제**: `readOnlyVectorIndex`가 `VectorIndex.load` 뒤 `index.attachOwners(session)`을 빠뜨려 CLI 벡터 히트가 `[]`가 되던 문제를 고치고, `VectorIndex`·`LexicalIndex`·`MemoryReadSession`을 첫 `backend.read`에서 지연 개방하며 `Layer` `Scope` 종료 시 `.close()`(`SearchControl`은 `Effect.acquireUseRelease`)로 해제하도록 바꿨다. 읽기 전용 CLI 임베더는 `allowDownloads: false`로 네트워크 다운로드·디스크 쓰기를 막는다.
- **그래프·유지보수(`memoryGraphRepairVersion = 5`)·메모 tombstone 정리**: `Graph.traverse` 상태를 `(nodeId, climbedTool)`로 분리해 직접 시드의 외향 확장을 보존하고 `touches`/`cites` 뒤 1:1 `returns(out)`을 허용했다. `MemoryGraphMaintenance.run`은 수리 배치 완료 뒤 `indexer.lexicalAll()`까지 드레인하며, 삭제된 진행 메모 tombstone(`memo = 'removed'`)도 `removed_memo`로 억제하고 `suppressedMemoryToolSql`은 대소문자 일치 `GLOB`을 쓴다.
- **검색 순위·창 선택·ONNX 워커 누수 방지**: `orderedVisits`는 시드당 최대 2개의 그래프 확장 도구 방문을 `0.85` 감쇠로 본 순위에 참여시키고, `locateMatchWindow`는 단일 `RegExp` 스캔으로 앞 300자 밖의 가장 변별력 높은 질의어를 골라 `spans`에 캐시하며, `effectiveRerankScore`는 `NaN` 격리와 도구 출력 마진 페널티(`1.0`)를 둔다. ONNX 워커는 `Load()`와 종료 finalizer에서도 `worker.ref()`를 유지하며 `from_pretrained` 취소 시에도 `dispose()`가 누락되지 않게 보호했다.

## 카드 에이전트의 `yield_card` 중단은 실패가 아니다 (2026-12-17)

카드 에이전트가 스스로 끝내지 말아야 할 카드(범위 밖 선행 작업이 필요함, 카드가 너무 큼, 규칙이 불분명함)를 실패 사다리에 올리지 않고 멈출 수 있게 `yield_card` 도구를 두었다.

- **닫힌 사유**: 사유는 `CardYieldReason`(JsonTaggedUnion: `MissingPrerequisite` | `TooLarge` | `RuleUnclear`)이다. 모델이 쓴 문장은 `note`에만 두고 그 값으로 분기하지 않는다("칸반 실패 사유는 닫힌 태그로"와 같은 원칙).
- **벌점 없음**: `yield_card`는 그 단계가 끝난 뒤 run을 정상으로 끝내 `CardAgentOutcome.Yielded`를 준다. `CardVerifier`는 돌지 않고 `failureStreak`는 그대로이며 실행 슬롯은 바로 풀린다. 카드는 새 상태 없이 `blocked`에 `CardHoldReason.Yielded`로 두고, 시도 결과 `CardAttemptOutcome`도 Yielded로 저장해 재시작 뒤 실패로 읽지 않는다.
- **계획자 라운드**: Yielded hold는 `"card_yielded"` 이유로 계획자를 깨운다. 기존 `planner_rounds` 한도 안에서 센다.
- **선행 카드 병합**: 같은 요청인지는 계획자가 note를 보고 정한다. `insert_prerequisite`는 선행 카드 한 장을 넣고 그 id를 여러 yield 카드의 `dependsOn`에 넣는다.
- **재개 경로**: `restatus`는 backlog/ready만 옮기고 blocked 카드를 깨우지 않으므로, 재개는 hold를 지우고 blocked → backlog로 옮기며 generation + 1, `failureStreak`는 그대로 둔다. 선행 카드가 끝나면 스스로 ready가 된다.
- **깨끗한 재시작**: worktree 모드는 `WorktreeDisposition.Restarted`로 커밋하지 않은 변경을 snapshot commit으로 `refs/kanban/snapshots/<goalInstanceId>/<cardId>/g<generation>`(refs/heads 밖)에 남기고 worktree와 카드 브랜치를 지워, 다음 lease가 최신 Goal HEAD에서 시작한다. sequential 모드는 파일을 그대로 두고 stash·reset·revert를 하지 않으며 generation만 올려 새 대화를 시작한다.
- **분할 한도**: `TooLarge`는 기존 `replaceCards` 분할을 쓴다. `PlanStep.splitDepth`(없으면 0, 분할된 카드는 부모 + 1)가 2를 넘는 분할은 `KanbanActionRefused` `"split_too_deep"`로 거절한다. 카드별 yield 횟수 한도는 따로 두지 않는다.
- **범위 밖**: `RuleUnclear` 질문을 이해관계자에게 넘기는 질문 묶음 형식과 그 답을 되돌리는 UI·흐름은 이후 Goal에서 다룬다. 이번에는 hold 사유를 기록하고 계획자를 깨우는 데까지만 한다.

## 위키는 엔진 SQLite의 Base와 Goal Overlay에 둔다 (2026-12-18)

프로젝트 위키(domain 페이지·규칙, developer ADR, 한영 단어사전)의 진실의 원천은 엔진 SQLite다. 레포 마크다운은 투영일 뿐이다.

- **Base**: `wiki_base_revisions`가 프로젝트마다 단조 증가하는 `base_revision`을 둔다. Base 행(`wiki_domain_pages`, `wiki_domain_rules`, `wiki_adrs`, `wiki_glossary`)은 마지막으로 바뀐 revision을 `changed_revision`에 남겨, Overlay를 연 뒤의 Base 변경을 결정론적으로 찾는다.
- **Overlay**: `wiki_overlays`는 Goal 하나에 하나(UNIQUE(project_id, goal_instance_id)), `goal_instance_id`는 외래키 없는 TEXT, 상태는 draft|approved|promoted|discarded. 항목은 `wiki_overlay_entries`에 (kind, entry_key)마다 JSON 한 행이며 NULL은 삭제다. 삭제된 Base 행은 `changed_revision`이 사라지므로, 승격한 Overlay는 항목을 지우지 않고 남기고 `wiki_overlays.promoted_revision`에 승격으로 만든 base_revision을 적는다(status가 promoted일 때만 NOT NULL). Base 변경(삭제 포함) 조회는 promoted_revision > base_revision_at_open인 승격 Overlay의 항목을 본다.
- **단어사전 유일성**: (project_id, lower(domain_term))와 (project_id, lower(code_term)) UNIQUE 인덱스. 기존 `project_terms`는 그대로 둔다.
- **마이그레이션**: 새 테이블만 더하는 단계라 기존 데이터에 영향이 없고 backfill은 없다. 이 단계로 올린 DB는 `user_version`이 올라가므로 이전 빌드는 테이블을 무시하는 게 아니라 `NewerThanBuild`로 DB를 열기를 거부한다. 되돌리려면 이 빌드 이상을 써야 한다. 테이블은 planner-statistics drainedTables에 넣지 않는다.
- **자동 승격은 Merged에서만**: `MergeQueue`가 Goal 병합 상태를 `GoalMergeState.Merged`로 기록할 때만 `Wiki.promoteOverlay(goalInstanceId)`를 부른다. 병합되지 않은 변경이 Base에 들어가는 유령 위키를 막으려고 `ManualMerge`·`PullRequestCreated`·Plan 승인에서는 승격하지 않는다. 사람이 병합을 확인하는 흐름은 나중에 공개 메서드 `promoteOverlay`를 부르면 된다.
- **폐기 경로**: 병합 상태가 `GoalMergeState.Stopped`(no_target, target_missing, conflict_stopped, goal_replaced)가 되거나, Plan이 닫히거나(보드 Close 포함), 새 Goal이 그 대화의 Goal을 교체하면 `discardOverlay`로 Overlay를 discarded로 둔다. Base는 그대로다.
- **외래키 없는 goal_instance_id**: Goal 인스턴스는 교체·삭제돼도 Overlay 기록(승격 이력 포함)이 남아야 하므로 `goal_instance_id`는 외래키 없는 TEXT NOT NULL이다. `project_id`만 `projects(id) ON DELETE CASCADE`다.
- **단어사전은 project_terms와 별개**: `wiki_glossary`는 새 테이블이며 `projects/terms.ts`·`project_terms`·`save_project_terms`는 바꾸지 않고 옮기지도 않는다.
- **마크다운은 순수 투영**: `renderWikiMarkdown(view)`는 유효 뷰에서 경로→내용 레코드를 만드는 순수 함수다. 레포 파일로 쓰거나 커밋하지 않는다.
- **읽기 도구**: engine-mcp `list_wiki`·`read_wiki_page`·`read_glossary`는 읽기 전용이고 folder의 프로젝트만 읽는다. conversation의 Goal이 그 프로젝트에 속할 때만 Overlay를 얹고, 아니면 Base만 보여 준다.

## 스펙 승인 잠금, Goal-HEAD 코드그래프와 결정론적 리졸버 (2026-12-18)

위키 3단계(Goal 3)에서 Goal Overlay를 보드 실행 동안 잠그고, 계획자와 카드 검증이 모델 호출 없이 계획·코드를 검사하게 했다.

- **스펙 승인 잠금**: `Workflows.move("run")`이 성공하면 `Wiki.approveOverlay`가 Overlay를 draft→approved로 바꾼다. Overlay가 없으면 `Option.none`이라 Overlay를 열지 않는 기존 흐름은 그대로다. 비었으면(`OverlayEmpty`, 단어사전만은 빈 것으로 본다) `"spec_empty"`, 순수성 위반(`DomainLayerImpure`)이면 `"spec_impure"`로 `WorkflowTransitionRefused`를 내고 전이를 롤백한다. move의 오류 타입은 늘리지 않고 `WorkflowActionReason`에만 더했다(app-api `sessions.ts` 거절 목록과 apps/agent 매칭도 맞춤). approved Overlay 쓰기는 `OverlayLocked`로 거절하고, planning으로 돌아가는 모든 경로(running→planning, Goal 개정)는 `reopenOverlay`로 draft로 되돌린다. 칸반 시작은 Overlay가 아직 draft면 `KanbanStartRefused` `"spec_not_approved"`로 거절한다. 오류 타입(`OverlayLocked`·`OverlayEmpty`·`DomainLayerImpure`)은 `wiki/contracts.ts`에 둔다. 삭제는 tombstone(`entry = NULL`)이라 스키마 마이그레이션이 없다.
- **도메인 계층 순수성 범위**: domain_page(title, summary)와 domain_rule(body)만 검사한다. `packages/`·`apps/`·`src/`·`node_modules/` 경로 조각과 `.ts/.tsx/.js/.jsx/.mjs/.cjs` 확장자를 단어 경계로 찾는 결정론적 정규식이다. ADR(modulePaths는 원래 경로를 담는다)과 단어사전(codeTerm, meaning)은 제외한다.
- **Goal-HEAD 코드그래프는 CodeGraph MCP와 별개**: MCP는 메인 체크아웃을 색인하므로 카드·Goal 브랜치의 코드를 보지 못한다. `resolver/code-graph.ts`는 `ctx/goal/<goalInstanceId>`의 HEAD 커밋(없으면 projectRoot HEAD) 트리를 oxc-parser(`requireRuntime`, 새 의존성 없음)로 직접 읽는다.
- **리졸버 규칙**: 카드 boundary 파일이 다른 카드 파일을 import·re-export(barrel 한 단계)하는데 `dependsOn`으로 닿지 않으면 빠진 의존, 순서 없는 카드의 boundary가 같은 파일을 덮으면 겹침이다. 예산은 카드당 파일 4개(디렉터리 boundary는 그래프 안 파일 수, 그래프에 없는 경로는 1개)와, fanIn >= 5인 공용 계약 모듈을 그 소비자 파일 2개 초과(`consumerLimit` = 2)와 한 카드에서 바꾸면 `contract_mixed_with_consumers`다. 경고일 뿐 계획을 자동으로 고치지 않는다.
- **단어사전 export 3단계**: 카드 검증 전에 바뀐 비테스트 .ts/.tsx의 export 식별자를 토큰화해 forbidden(카드 검증 실패, 검증자 없이 `Rejected`), canonical, unmapped로 나눈다. unmapped는 기록만 하고 소비하지 않는다(블라인드 판정은 4단계). 위키·git·파서를 못 읽으면 검사를 건너뛰고 평소대로 검증한다. `project_terms`와 무관하다.
- **edit_wiki_overlay 세탁 방지**: provenance `memory`는 이 프로젝트의 실제 기억 node id가 있어야 하고, `code_confirmed`는 Goal이 첫 초안인 동안 거절한다. 확인하지 않은 코드 동작이나 지어낸 근거가 스펙(위키)으로 세탁되지 않게 하려는 것이다. 확인되지 않은 동작은 사용자에게 묻는 blocking 질문으로 만든다.
- **권위 순서**: 출처가 어긋나면 이 Goal에서 사용자가 확인한 것 > 기억 그래프의 과거 결정 > Base 위키 > 코드 순으로 따른다(`wikiGuidance`).
- **모델 입출력에 `_tag` 없음**: `read_wiki`·`edit_wiki_overlay`·`resolve_plan_graph`의 입출력은 `state`·`type`·`error` 같은 평범한 필드를 쓴다.

## 2026-12-18 스펙 검사 거절이 연속 2회면 사람에게 묻는다

- `kanban_goals.spec_rejections`(기본 0, `>= 0`)는 Goal 브랜치 검증의 specCheck 달린 `Rejected` 연속 횟수다. 1회차는 평소처럼 `VerifyFailed`(계획자 `goal_unverified`), 2회차부터는 `@goal`의 `SpecCheckRejected` human_decision을 기존 `AwaitingDecision` 상태로 묻는다. 검증 통과와 답(redesign·update_wiki)은 0으로 되돌리고, specCheck 없는 거절과 미판정은 세지 않는다. update_wiki는 Overlay를 draft로 다시 연다. 마이그레이션은 전진 전용이며 기존 행은 0이다.

## Goal 병합 전 블라인드 인터페이스 검사와 행동 스펙 실행 (2026-12-18)

위키 4단계(Goal 4)에서 Goal 브랜치를 병합하기 전 `.goal` 체크아웃에서 `InterfaceReviewer` → `BehavioralSpecRunner` → `GoalVerifier` 서브에이전트 순서로 검사한다(`subagent-card-agent.ts`의 `verifyGoal`). 앞 단계가 통과하지 못하면 뒤 단계는 돌지 않는다.

- **블라인드 .d.ts 2계층 추출**(`resolver/declarations.ts`): 1계층은 체크아웃 자신의 `node_modules/.bin/tsc`를 가장 가까운 `tsconfig.json`으로 `--emitDeclarationOnly` 실행해 `.d.ts`를 얻는다(0 아닌 종료여도 쓴 파일은 쓴다). tsc나 tsconfig가 없거나 파일의 `.d.ts`가 안 나오면 2계층으로 oxc-parser가 export 문의 시그니처와 JSDoc만 남기고 함수 본문과 값 초기화를 잘라낸다. 설치된 `typescript@7.0.2`(네이티브 tsgo)에는 JS 컴파일러 API(`ts.createProgram`, `ts.transpileDeclaration`)가 없으므로 부르지 않고, 새 의존성도 더하지 않는다.
- **InterfaceReviewer 입력 제한**: 단어사전 금지 동의어 export(`checkGlossaryExports`의 forbidden)는 모델 호출 없이 거절한다. 위키가 비었거나 export가 없으면 호출 없이 통과한다. 그 밖에는 verifier 역할 모델에 도구·기록 없는 `singleAnswer` 한 번만 묻고, 프롬프트에는 바뀐 파일의 .d.ts 시그니처, 단어사전 역매핑과 매핑 없는 export, WikiView 도메인 규칙, accepted ADR만 넣는다. 구현 코드, 카드 설명, 에이전트의 변명은 넣지 않는다.
- **행동 스펙 진입 검사와 실행**: 유효 WikiView 도메인 규칙의 specAnchor마다 진입 검사(스펙 파일 존재, e2e면 e2e import·`describe`·`test`, 앵커 줄의 `test(`, e2e config)를 먼저 하지만 진입 검사는 실행을 대신하거나 우회하지 않는다. e2e는 체크아웃의 로컬 `e2e` 바이너리(소유 패키지, 다음 체크아웃 루트; `PATH`는 찾지 않음)로 `e2e run <specRef> --no-cache`, scenario·unit은 로컬 `vp test run <file>`로 돈다. 바이너리 없음, 0 아닌 종료, 10분 타임아웃(exitCode null)은 모두 specCheck.check `"behavioral_spec"`의 `Rejected`이고 스킵은 없다.
- **spec_rejections 연속 거절 정지**: specCheck가 달린 연속 거절 2회째에 Goal 단위(`@goal`) `SpecCheckRejected` human_decision으로 멈춘다(새 `GoalMergeState` 없이 기존 `AwaitingDecision`). 선택지는 `redesign`과 `update_wiki`뿐이며 검사를 건너뛰는 ignore/bypass/skip/proceed는 두지 않는다. occasion 키는 `spec_check_rejected:<answered>`로, 그 Goal에서 이미 답한 SpecCheckRejected 요청 수를 넣어 다음 정지가 앞서 답한 요청과 합쳐지지 않게 한다.
- **Overlay 재잠금 재검증과 draft 병합 금지**: `update_wiki` 답은 Overlay를 draft로 되돌린다. Goal 브랜치를 검사·병합하기 전 `relockOverlay`가 draft Overlay를 `approveOverlay`로 다시 잠그고, 잠그지 못하면(`OverlayEmpty`, `DomainLayerImpure`, `OverlayNotActive`) specCheck 없는 `VerifyFailed`로 두어 draft 스펙으로는 병합하지 않는다. 이 실패는 spec_rejections에 세지 않는다. 다시 잠기면(또는 잠긴 스펙에서 specCheck 거절이었으면) 같은 head에서 Goal 검사를 처음부터 다시 돈다.

## 이해관계자 질문, 에이전트 가정, 4-A 재조정과 Checkpoint ② 배포 전 브리핑 (2026-12-18)

팩토리 5단계(Goal 5)에서 비개발 이해관계자에게 묻는 질문과 에이전트의 작은 가정을 Goal 단위로 저장하고, 비동기로 도착한 응답을 보드에 반영하며, 병합 직전에 사람에게 브리핑을 보여 주게 했다.

- **이해관계자 질문은 `goal_questions`에 따로 둔다**: 계획자가 역할(`recipientRole`), 선택지(label, experience, buildCost), `defaultChoiceId`, origin(`new_spec`·`legacy_behavior_confirmation`)으로 쓴다. 답이 올 때까지 일은 기본 선택지를 따른다. 질문은 복사·붙여넣기로 사람에게 보내므로 결정론적 자급자족 검사(`selfContainmentProblem`)로 코드 경로·내부 용어 없이 읽히는지 본다. copyText 같은 한국어 고정 문구는 lingui 카탈로그 대상이 아니다. 편집은 Goal이 있는 동안 계획·실행 단계 모두 허용하고 완료·종료된 Goal에는 거절한다. HumanDecision이나 Goal 산출물의 openQuestions와 다르다.
- **에이전트 가정은 `goal_assumptions` 테이블로 분리한다**: 계획자(`edit_goal_questions`)와 카드 에이전트(`record_assumption`)가 막지 않는 작은 구현 가정을 summary, rationale, cardId, recordedBy로 남긴다. Goal 산출물의 `assumptions`와 `project_terms`는 바꾸지 않는다.
- **4-A 재조정**: `answerQuestion`은 응답이 지금 유효한 선택(`effectiveBefore`)과 같으면 기존 resolution을 유지하고(미응답이었으면 `confirmed_default`), 칸반 실행 전(활성 `kanban_goals` 행 없음)에 다르면 `applied_pre_merge`, 실행 중 병합 전에 다르면 `reconciling`, 병합 후면 `unapplied_post_merge`와 `suggestedGoal` 제안이다. 병합 후는 merge가 Merged·ManualMerge·PullRequestPending·PullRequestCreated·PullRequestUncertain·PullRequestFailed이거나 Goal/Plan이 completed·closed인 상태이고, 그 밖은 병합 전이다. 병합 후 응답은 카드나 Goal을 재오픈·수정하지 않고 새 Goal을 자동으로 만들지도 않는다.
- **note는 분기 조건이 아니다**: `choiceId === effectiveBefore`면 note만 갱신한다.
- **QuestionReconciling hold**: reconciling 응답은 영향받는 카드에 `CardHoldReason.QuestionReconciling { questionIds }`를 건다. in_progress/verify는 실행을 멈추고 blocked로 가며 generation·failureStreak는 그대로다. backlog/ready는 열을 유지하되 orchestrator의 assignable이 이 hold를 가진 카드를 뺀다. done 카드는 역전이하지 않는다(계획자는 새 카드를 더한다). 열린 병합 리뷰는 닫고, 계획자를 `question_answered`로 깨운다. `mark_reconciled`는 다중 `reconciling` 질문 중 일부만 완료되면 남은 질문 ID로 `QuestionReconciling` hold를 유지하고, 어떤 카드를 잡던 질문들이 모두 완료되면(`reconciledCardIds`에 생략된 카드 포함) hold를 풀고 blocked 카드를 failureStreak 증가 없이 ready(의존 미완이면 backlog)로 되돌린다. Goal 검증(`Verifying`) 도중 reconciling 응답이 들어오면 검증 종료 시 `verifiedHead`와 `merge`를 모두 `null`로 초기화하며, reconciling 질문이 남은 Goal은 Verifying·PreReleaseReview·Merged로 가지 않는다.
- **Checkpoint ②**: Goal 검증이 통과한 뒤 `hasFactoryBriefing`(draft 또는 approved Overlay, 이해관계자 질문, 에이전트 가정 중 하나)이 참이면 Goal 단위(`@goal`) `PreReleaseReview` HumanDecision을 묻고, 아니면 기존 병합 경로(비보호 자동 병합, 보호 브랜치 ProtectedBranchMerge)를 그대로 탄다. 선택지는 merge·create_pr·manual_merge·rework이고, 보호 브랜치에서는 PreReleaseReview가 ProtectedBranchMerge를 대신해 create_pr·manual_merge가 같은 경로(createPullRequest, ManualMerge)를 탄다. occasion 키는 head를 담아 rework 뒤 새 head에서 새 요청을 만든다.
- **배포 전 브리핑 3요소와 canRelease**: `PreReleaseBriefingView`는 wikiDiff(Overlay 대 Base의 도메인 페이지·규칙, ADR, 단어사전과 한국어 markdown 요약), questions(implementedDefaults, answered, reconcilingCount), assumptions다. 코드 diff는 싣지 않는다. `canRelease = overlayStatus !== "draft" && reconcilingCount === 0`.

## stageOnly는 session_workflows의 열에 둔다 (2026-12-18)

Goal 7에서 대화가 준비된 Plan(plan.status ready)에서 검토를 기다리게 하는 `stageOnly` 플래그를 더했다.

- **저장 위치**: `session_workflows.stage_only INTEGER NOT NULL DEFAULT 0`(마이그레이션 `sessionStageOnlyMigration`, 배열 끝에 추가). 세션 키의 고칠 수 있는 행이라 고치지 않는 `workflow_state_revisions`에는 넣지 않는다. 기존 행은 0(false)으로 읽혀 backfill이 없고, 되돌리기는 열을 지우는 것이다. 예전 revision을 디코드하면 stageOnly는 false다.
- **읽기와 쓰기**: `Workflows.get`이 `w.stage_only`를 `WorkflowState.stageOnly`로 얹고, `save`는 phase가 planning일 때만 그 값을 쓰고 그 밖에는 0을 쓴다. 그래서 Move run·Move chat·Goal 중지(stop)·완료처럼 planning을 떠나는 모든 저장이 지운다. Move goal은 `stageOnly`가 주어지면 그 값으로, 없으면 지금 값을 유지한다.
- **효과**: auto/full 권한 모드에서도 stageOnly인 대화의 준비된 Plan은 소유자가 자동 승인하지 않는다(`chat.ts`). 사용자가 Move run(`/execute`, 페이지 승인)으로 시작한다. ACP에서는 `/goal --stage [글]`로 켠다.

## allHeld는 카드를 human_decision으로 옮기지 않는다 (2026-12-18)

Goal 7에서 `KanbanBoardView.allHeld`를 순수 함수 `boardAllHeld`로 계산한다. 남은 일이 모두 사람의 hold를 기다릴 때 보드·MCP(`read_goal_board`, `wait_goal_board`의 `all_held`)에 알리기만 하고, 카드는 backlog/ready에 둔 채 hold로 남긴다. human_decision 열로 옮기지 않으며 HumanDecision 요청도 만들지 않는다. backlog/ready + hold 불변식과 실패 사다리를 그대로 두기 위해서다. hold는 그 카드의 재시도 대기(notBefore)를 지운다.

## change_goal_board 하나로 보드를 다루고 requeue를 합친다 (2026-12-18)

MCP·ACP의 보드 변경은 `change_goal_board`의 `BoardChange` 하나로 둔다. `requeue`는 카드의 열린 판단이 RetryExhausted면 그 판단에 requeue로 답하고, 다른 판단이 있으면 `decision_pending`으로 거절하며, 없으면 `BoardIntent.Requeue`를 보낸다. 호출자가 판단 응답과 재대기를 구별하지 않아도 된다. `hold`·`release`는 칸반 전 draft·ready Plan에서도 되고, `start`는 ready Plan을 Move run으로 승인한 뒤 보드를 돌리며, `pause`·`resume`은 `Control`로 보낸다.

## wait_goal_board는 프로세스 안 이벤트로 기다린다 (2026-12-18)

`wait_goal_board`는 폴링하지 않고 `AppEvents.sessionStream(conversation)`을 프로세스 안에서 구독해 `ready`·changed 프레임마다 스냅샷을 다시 읽는다. 첫 읽기는 구독 뒤라 사이 변경을 놓치지 않는다. 깨움 사유는 decision → approval → all_held → loop_stopped → planner_stalled → blocked → staged(`running === null`) → merged/completed/closed 순서이고, approval은 draft Overlay에 도메인 페이지·규칙·ADR이 하나라도 있으면 비지 않은 스펙으로 센다. 구독과 그 fiber는 답, 시간 초과, MCP 요청 취소 때 끝난다.

## 계정 전환과 역할별 모델·계정 선택은 직교 API/MCP 도구로 분리한다 (2026-12-19)

초안 Goal 7의 `select` `applyToRoles`는 모든 역할이 한 구독 공급자만 쓴다는 가정이라 제거하고, 계정 전환과 모델/역할 설정을 직교하게 분리했다.

- **계정 전환(`POST /api/accounts` `select`, `select_provider_account`)**: `anthropic`·`openai` 프로필과 `openai-compatible` 엔드포인트의 활성 계정만 바꾼다. 역할 슬롯(`planner`·`executor`·`verifier`·`skillRouter`·`improvement`)에는 부수 효과를 내지 않으며, 계정을 `remove`할 때만 지워진 계정 id를 가리키던 죽은 핀을 정리한다(`clearRoleAccountPins`).
- **관측(`list_provider_accounts`)**: 구독 계정·호환 엔드포인트·선택적 모델 목록(`includeModels`)·전역 선택 모델과 함께, 각 역할 슬롯의 해석 상태 `accountMode`(`off`·`follows_selected_model`·`follows_provider_account`·`pinned_account`·`compatible_endpoint`)를 명시적으로 답한다.
- **명시적 전환(`set_model_selection`)**: 타 에이전트가 SQLite(`agent.db`)나 `config.json`을 직접 수정하지 않고, `AppApi` 검증 경로(`/api/models/:model`, `/api/settings/{kanban,skill-router,improvement-model}`, `/api/sessions/:session/model`)를 통해 `default`·각 `ModelRole`·`conversation`의 모델과 계정/엔드포인트를 하나씩 안전하게 바꾸거나 초기화(`null`)한다. 토큰·apiKey·keychain·자격 증명은 읽거나 내보내지 않는다.

## 사용자 설정·프로젝트·런타임 제어 표면도 engine-mcp 도구로 연다 (2026-12-19)

T3 Code 설정 패널·프로젝트 설정·Goal 보드 런타임 화면에는 노출되지만 타 에이전트가 접근할 수 없던 표면들을 `AppApi`를 거치는 7개 도구로 `engine-mcp`에 추가했다.

- **전역 설정(`read_engine_settings`, `update_engine_settings`)**: `goals`(동시성·프로젝트 순서·역할 슬롯), `memory`(요약 시작 비율·recall·임베딩·모델 다운로드·해석 실패 재시도·대화 가져오기), `tools`(skillRouter·Kagi on/off·이미지 생성·타 공급자 미디어 동의), `improvements`(모델 슬롯·스캔 시작/중지·리포트 요약). 리포트는 저장소, 리포트 파일 경로, 항목 제목만 돌려주고 본문과 근거는 그 파일에서 읽는다(2026-12-22, 본문까지 실으면 응답 하나가 17만 자에 달했다). 읽기 응답은 다른 도구가 이미 돌려주는 데이터를 싣지 않는다. 프로젝트 순서는 `list_projects`가 그 순서로 정렬하고 프로젝트마다 `order`를 붙여 돌려주며, 역할 슬롯(planner·executor·verifier·skillRouter·improvement)은 `list_provider_accounts`만 돌려준다(2026-12-22, 프로젝트 102개의 순서 목록만으로 1.5만 자였다). 순서 변경(`project_order`)은 여전히 `update_engine_settings`로 한다. `JsonTaggedUnion` 응답은 항상 `Schema.encodeEffect`로 인코딩해 `_tag`를 내보내지 않는다.
- **프로젝트(`list_projects`, `read_project`, `configure_project`)**: `list_projects`는 등록된 프로젝트(숨김 포함)를 Goal 스케줄러가 처리하는 순서로 정렬해, 프로젝트를 구별하는 데 필요한 것만 돌려준다. `id`, `name`, `root`(이름은 겹칠 수 있다), 순서 위치 `order`(순서에 없으면 생략), 숨긴 프로젝트에만 붙는 `hidden: true`다. 설정과 Goal 순서(`permissionMode`·`crossRecallExcluded`·`hiddenAt`·`folderMissing`·`protectedBranches`·`goalOrder`)는 `read_project`로 한 프로젝트씩 읽는다(2026-12-22, 목록마다 상세를 실으면 프로젝트 102개에 3만 자였고 프로젝트마다 앱 API를 한 번씩 불렀다). `configure_project`는 폴더 등록(`project_rejected`의 `reason` 전달)과 설정 변경을 하고, 바뀐 프로젝트를 `read_project`와 같은 형태로 돌려준다.
- **호환 엔드포인트(`configure_compatible_endpoint` + `list_provider_accounts` 확장)**: 키체인에 저장된 API 키를 받거나 내보내지 않고 엔드포인트 URL/모델 메타데이터 조회, 추가/갱신/이름 변경/삭제, 모델 탐색·등록·삭제·테스트를 지원한다.
- **세션·서브에이전트 런타임(`read_goal_agents`, `control_goal_session`)**: 서브에이전트 목록, 카드 worktree 경로(`cardFolder`), 트랜스크립트 요약(원시 인자/결과 제외), 승인 응답(`answer_approval`), 서브에이전트 메시지(`message_subagent`), 대기열(`enqueue_message`·`read_queue`·`remove_queued`), 세션 권한 모드(`null` 복원 포함), 스킬 조회/비활성화, 이름 변경, 취소, 압축(`compact`).

## Vite+ 1.11.1, @effect/tsgo 0.78.0(tsrs), Effect 4.2.0 업그레이드 및 빌드·검사 병렬화 (2026-12-19)

- **Effect 4.2.0**: catalog 6개를 4.1.5에서 4.2.0으로 올렸다. `ChildProcessSpawner.exitStatus` / `ExitStatus`가 upstream에 포함돼 해당 patch hunk를 제거하고, 나머지 patch 3개(`effect`, `@effect/platform-node`, `@effect/platform-node-shared`)를 4.2.0 기준으로 zero-fuzz 리베이스했다.
- **Vite+ 1.11.1 + `@effect/tsgo` 0.78.0(`tsrs`) + TypeScript `7.1.1-rc`**: `vite-plus` 1.11.1(`@voidzero-dev/vite-plus-core` 8.4.4001), `oxlint` 1.97.0, `tsrs` 7.1.0-rc.3, `typescript` `7.1.1-rc`(catalog 통일), `ttsc`/`@ttsc/graph` 0.40.3, `pnpm` 12.30.1, Node 26.14.0으로 올리고 `prepare`에 `effect-tsgo patch --typescript --oxlint --tsrs`를 적용했다. `typescript` `7.1.2`(2026-12-17)는 `@effect/tsgo` 0.78.0에 프리빌트 바이너리가 없어 다음 `@effect/tsgo` 릴리스를 기다리며, `tsrs` 7.1.0-rc.3과 같은 `7.1.1-rc`에 맞췄다.
- **`effecttsgo/missed-pipeable-opportunity` 비활성화**: `@effect/tsgo` 0.78.0에서 이 규칙이 단항·Schema 생성자 호출까지 넓어져(`Option.getOrNull(Option.map(...))` 등 1,606건) Oxlint에서 `pipeableMinArgCount` 옵션을 노출하지 않는 한 과잉 진단을 내므로 기본값(`off`)으로 되돌렸다.
- **빌드·검사 최적화 및 무상태 병렬 `typecheck`**: 루트 `run.cache`를 `{ scripts: false, tasks: true }`로 조정하고 `build`의 `--no-cache`를 제거해 하위 태스크 캐시를 복원했다. `packages/turbovec/Cargo.toml`에 `[profile.release]`(`lto = "thin"`, `strip = "symbols"`)를 추가하고, `apps/agent/scripts/package.ts`의 워커 번들·파일 복사·해싱과 `tools/typecheck.ts`(중복 `server/tests` 제거, `concurrency: 5`)를 병렬화했다. 6개 `tsconfig.json`에서 `incremental`·`composite`·`tsBuildInfoFile`을 제거하고 `declaration: true`·`noEmit: true`는 유지해 TS2883 선언 이식성 검사는 그대로 두면서 병렬 `tsc`·대규모 수정 시 `.tsbuildinfo` 오염으로 인한 가짜 타입 에러를 막았다. `shadcn/*` 규칙은 `**/*.{tsx,jsx}` 및 `apps/agent/app/**/*.{ts,tsx}`로 한정하고, `lint/wording/check/worker.ts`에 정책 해시 기반 디스크 캐시를 두어 warm 실행에서 Kiwi 로딩을 건너뛴다.
- **Node 26.14.0 `node:sqlite` 스칼라 서브쿼리 JSON subtype 유지**: 번들된 SQLite에서 `json_object(..., (SELECT json_group_array(...)))`가 배열 대신 문자열 `"[]"`를 내보내므로, `packages/memory-agent/src/workflow/state-rows.ts`의 `revisionStateSql`이 `ledger` 서브쿼리를 `json(...)`으로 감싼다.

## 엄격 린트 전면 활성화 및 `missed-pipeable-opportunity` 재도입 (2026-12-19)

- **무경고 강제 정책**: `vite.config.ts`에서 `allocation/*` 3개 규칙을 `error`로 올리고 `lint.options`에 `denyWarnings: true`, `reportUnusedDisableDirectives: "error"`를 켜 경고나 불필요한 억제 주석이 남지 않도록 했다.
- **`effecttsgo/*` 추가 활성화 및 `missed-pipeable-opportunity` 재도입**: `for-loop-push-to-for-each`, `map-map-error-to-map-both`, `missing-concurrency-option`, `prefer-effect-number`, `promise-all-in-effect`, `promise-race-in-effect`, `provide-merge-all-to-array`, `type-union-to-schema-union`, `effect-try-without-catch`, `prefer-schema-tagged-error`를 `error`로 켰다. `@effect/tsgo` 0.78.0의 `missed-pipeable-opportunity`는 `tsconfig.json` 플러그인 설정(`pipeableMinArgCount: 3`)을 6개 `tsconfig.json` 모두에 넣어 앞선 비활성화 결정을 대체하고 3중 이상 중첩 호출만 `.pipe(...)`로 변환하도록 재도입했다.
- **Oxlint `correctness`/`suspicious` + React/Hooks/Compiler 규칙**: `plugins: ["eslint", "typescript", "unicorn", "oxc", "react", "import", "promise", "vitest"]`와 `categories: { correctness: "error", suspicious: "error" }`를 켜고, `**/*.{tsx,jsx}` 및 `apps/agent/app/**/*.{ts,tsx}` override에 `react/exhaustive-deps`, `react/exhaustive-effect-dependencies`, `react/refs`, `react/rules-of-hooks`, `react/set-state-in-effect`, `unicorn/require-post-message-target-origin`을 `error`로 켰다.
- **명시적 `off` 예외**:
  - `effecttsgo/*`: `api-stability-leak`(내부 workspace 패키지), `global-json`·`prefer-schema-over-json`(Effect 내부는 `global-json-in-effect`로 차단, 순수 경계는 표준 JSON), `no-static-layer-on-service`(정적 `Service.layer`/`live` 관례), `prefer-barrel-import`·`prefer-namespace-import`(모듈별 상호 배타 스타일), `prefer-effect-array`·`prefer-effect-record`·`prefer-effect-string`(표준 불변 메서드 스타일), `sql-tagged-row-type-to-sql-schema`(저장소 경계의 명시적 `Schema` 디코드), `unstable-api-usage`(공식 Effect RPC/Workflow/SQL 사용), `yield-in-call-argument`(`@effect/vitest`의 `expect(yield* ...)` 관례 및 0.78.0 autofixer의 중복 식별자·중괄호 누락 버그).
  - Oxlint 일반/플러그인: `eslint/no-shadow`, `eslint/no-underscore-dangle`, `import/no-unassigned-import`, `react/react-in-jsx-scope`, `typescript/consistent-return`, `unicorn/consistent-function-scoping`, `typescript/no-unsafe-type-assertion`(`anti-slop/require-safety-comment-for-type-assertion`과 중복), `typescript/no-unnecessary-type-parameters`(`anti-slop/no-unknown-parameters`가 경계의 `(value: unknown)`을 금지하므로 `<A>(value: A)` 시그니처를 유지), `unicorn/require-post-message-target-origin`(루트/Node `worker_threads`·`BroadcastChannel`·`MessagePort`는 `targetOrigin`을 받지 않음; 브라우저 UI override에서만 `error`로 유지), `vitest/no-standalone-expect`(`@effect/vitest`의 `it.effect`/`it.scoped`/`it.live` 등 헬퍼).
- **리팩터링 중 확인·수정한 실제 버그**: `packages/memory-agent/tests/support/hold-stdio.ts`에서 `yield* child.unref`가 돌려준 재참조(`Reref`) effect를 `yield*`해 detached 자식을 다시 참조하던 문제를 `yield* Effect.asVoid(child.unref)`로 수정했고, `apps/agent/app/entry/report/report-delivery.tsx`, `apps/agent/app/routes/report.tsx`, `apps/agent/app/components/ui/message-scroller.tsx`, `apps/agent/app/hooks/use-mobile.ts`, `apps/agent/app/components/ui/sidebar.tsx`의 렌더 중 ref 접근·동기 `setState` in `useEffect`·cleanup `.current` 접근을 `react-router`의 `useSearchParams`, SSR 패치된 `react-simplikit`의 `useStorageState`·`useIsClient`·`usePreservedCallback`, 파생 상태로 정리했다. `packages/memory-agent/src/runtime/failed-spans.ts`는 `BroadcastChannel.addEventListener` 후 `unref()`를 호출하도록 순서를 맞췄다.

## 파일 비밀 저장소의 OS 키체인 1회 자동 마이그레이션 (2026-12-19)

- ad-hoc 서명된 macOS 엔진 바이너리는 업데이트할 때마다 CDHash가 바뀌어, `SecKeychain` 항목별 ACL이 초기화되고 계정·키 개수만큼 비밀번호 창이 반복해서 뜬다.
- Context Agent Desktop 같은 호스트가 `CONTEXT_AGENT_SECRET_DIRECTORY`, `CONTEXT_AGENT_SECRET_KEY`, `CONTEXT_AGENT_SECRET_MIGRATE_KEYCHAIN=1`(또는 `true`)을 함께 넘기면 `fileEntry`(`packages/memory-agent/src/runtime/keyring.ts`)는 없는 항목을 읽을 때 OS 키체인을 1회 조회해 AES-256-GCM 파일로 옮긴다.
- 키체인 조회 전에 파일 암호화 키(`fileKey`)를 먼저 검증해, 키가 없거나 잘못되면 키체인 창을 띄우지 않고 R14 실패(`key_missing`/`key_invalid`)로 끝낸다. 조회 실패(사용자 취소 등) 시에는 파일과 표식을 남기지 않는다.
- 빈 조회·쓰기·삭제 시 `.keychain-migrated/<sha256>` 표식을 남겨 빈 슬롯을 반복 조회하거나 삭제한 값이 기존 키체인에서 되살아나지 않게 하며, OS 키체인 항목은 삭제하지 않는다(`SecKeychainItemDelete`의 추가 프롬프트와 구버전 롤백 손실을 피함).

## 위키 `Knowledge` 층 분리와 프로젝트 단위 위키·널리지 베이스 조회 API (2026-12-19)

`split-wiki`의 규범·비규범 경계와 그래프 기반 추적 규칙을 차용해, 사용자가 T3 Code 설정(`Settings > context-agent > Wiki & knowledge`)과 외부 에이전트가 프로젝트의 LLM 위키와 기억 그래프를 한곳에서 읽고 검색·추적할 수 있게 했다.

- **비규범 `Knowledge` 층(`wiki_knowledge`, `knowledge_article`)**: `DomainPage`/`DomainRule`(규범), `Adr`(기술 결정), `GlossaryEntry`(용어) 옆에 `KnowledgeArticle`을 일급 위키 항목으로 추가했다. `knowledgeLayerImpurity`는 코드 경로·확장자뿐 아니라 규범적 표현(`MUST`, `반드시 ~해야 한다`, `금지한다` 등)을 차단해 배경 지식과 규범 규칙이 섞이지 않게 한다. `wiki_overlay_entries`의 `kind` CHECK 제약을 `'knowledge_article'`까지 넓히는 추가 마이그레이션(`wikiKnowledgeMigration`)을 뒤에 붙였다.
- **프로젝트 단위 읽기 API(`/api/projects/:project/*`)**: Goal 세션 ID 없이도 프로젝트의 위키·이해관계자 질문·기억 그래프를 볼 수 있도록 `GET /api/projects/:project/wiki`, `GET /api/projects/:project/memory`, `GET /api/projects/:project/memory/:node`를 `ProjectsGroup`에 추가했다. `wiki`는 Base 또는 선택한 Goal Overlay 뷰, 프로젝트의 오버레이 목록, 정정/철회된 기억 `nodeId`를 인용하는 `challengedProvenance`, `workflow_goal_instances`·`kanban_goals`와 조인한 전체 질문·가정·오픈 번들, 마크다운 투영을 함께 내려준다. `memory`는 검색어 유무에 따라 하이브리드 검색(`MemorySearch`)과 최신 유의미 노드 탐색을 지원하고, `memoryNode`는 `readStructuredEvidence`와 `traceStructuredEvidence`를 묶어 원문 페이지·정정/철회 사유·인과 체인을 돌려준다.
- **MCP 동등성**: `list_wiki`에 `knowledge` 요약과 `challengedProvenance`를 포함하고, `read_wiki_page`에 `kind: "knowledge"`를 추가했으며, `read_question_bundle`은 `conversation` 대신 `folder`(프로젝트 전체)와 선택적 `recipientRole` 필터를 받을 수 있다.

## 전체 저장소 Ratchet 강제, JSDOM 제거, 격리·고속 TestEnv 및 `ready` CI 게이트 일원화 (2026-12-20)

- **전체 저장소 Ratchet 강제**: `AGENTS.md`의 `no-unknown-type`을 `warn`에서 `enforce`로 올리고 `ratchet check --base 4b825dc642cb6eb9a060e54bf8d69288fbee4904`로 저장소 전체를 0건(`0 enforce · 0 warn · 0 shadow`)으로 맞췄다. 억제 주석(`oxlint-disable`, `eslint-disable`, `@ts-expect-error`, `@ts-ignore`)·`any`·`let`·`while`·`throw`·`switch`·`"k" in obj`·`: unknown`을 제거하고, `no-unknown-type` 패턴은 `(:\s*unknown(?:[^\w.-]|$)|<unknown>|\bas\s+unknown\b)`로 다듬어 하이픈 문자열(`"golden:unknown-tool"`) 오탐 없이 실제 TypeScript `: unknown` 표기를 모두 잡는다.
- **JSDOM 제거 및 Chromium 브라우저 테스트**: `jsdom`, `@types/jsdom`, `apps/agent/app/components/ui/dom-globals.ts`, 정적 래퍼 테스트를 지우고 실제 상호작용 UI 계약을 Vitest Browser Mode(Playwright Chromium, `apps/agent/app/**/*.browser.tsx`)로 옮겼다. `vite.config.ts`에서 `react/only-export-components`를 `error`(React Router route export·`components/ui/**`·테스트 파일 예외)로 켜고, `/report`의 도메인 모델과 컴포넌트를 `report-*-model.ts` / `report-*.tsx`로 분리했다.
- **격리·고속 `TestEnv` 및 스위트 재분류**: `packages/memory-agent/src/testing/`(`memory-agent/testing` subpath export)로 테스트 유틸을 모으고 `OAuthKeychain.memory`, `OpenAICompatibleSettings.memoryLayer`, `inMemoryVectorIndexLayer`, `SynchronizedRef` 캐시 사전 마이그레이션 SQLite 템플릿 DB를 기본 연결했다. `OpenAICompatibleSettings.layer`의 요구사항 타입을 `layers.ts`에서 `typeof OpenAICompatibleSettings.layer`로 맞추고, 무거운 `src/` 테스트와 네이티브 엔진 테스트를 `tests/` 및 `test:engine`으로 재분류해 `test:unit`을 3초 미만으로 줄였다.
- **죽은 도구 제거·테스트 통합·런타임 수정**: 사용되지 않는 `0.5.1` code-skills/delegate 도구를 제거하고, 일회성 마이그레이션 테스트를 `tests/db/migrations.test.ts`로 통합하며, `tests/tool-effects.test.ts`를 정규식 파싱 대신 실제 런타임 도구 서비스 검증으로 다시 썼다. Effect `4.2.0`의 `OwnerWorkflowEngine`(`Workflow.intoResult` 내부 `deferredState.trackRun`, interrupt 시 `suspended = false` 및 `Effect.uninterruptible` 선저장, terminal 상태 가드), SQLite `3.54.1` `json(...)` 서브타입 유지, `model-feature-flags.ts`의 `Record.get` + `Option.contains(false)` 선택적 override 검사를 반영했다.
- **고아 스크립트·의존성 정리 및 CI 일원화**: `tools/chat-store-check/`, `tools/navigation-verification.mjs`, `apps/agent/scripts/navigation-fixtures.ts`, `tsconfig.graph.json`, `ttsc`/`@ttsc/graph` 등 미사용 스크립트·의존성을 정리하고 `AGENTS.md`의 탐색 안내를 CodeGraph 단일로 맞췄다. `vp run ready`와 `.github/workflows/ci.yml`이 `vp check` → `vp run ratchet` → `vp run i18n:check` → `vp run typecheck` → `vp run test:lint` → `vp run -r test` → `vp run memory-agent#test:engine` → `vp run test:browser` → `vp run -r build`를 모두 실행한다.

## 위키화는 제안까지만 하고, 규칙의 근거는 사용자 발화만 인정한다 (2026-12-21)

- 계기: 엔진 프로젝트의 Base 위키를 열어 보니 "RRSI 실험 실행 3b52604e를 모니터링한 기록", "memory-agent 전체 테스트 56건 실패 원인" 같은 일회성 작업 기록이 Knowledge 층에 있었다. domain 페이지는 기능 플래그와 이미 지운 기능(Goal별 native artifact, 규칙 19개)이 차지했고, 제품의 중심 개념에는 페이지가 없었다. 위키화 잡이 대화가 많았던 묶음을 그대로 증류했고, 에이전트가 쓴 글도 근거로 인용했고, 결과를 스스로 승인해 Base에 올렸기 때문이다.
- 결정(사용자): 위키는 제품을 설명하고, 그 제품에 한 작업을 기록하지 않는다. 기억은 페이지의 근거이고 페이지를 만드는 주체가 아니다.
  - 잡은 제안만 한다. 결과는 `wiki-distill:<uuid>` Overlay에 draft로 남고, 사람이 승인해야 Base에 들어간다(`approve_distilled_overlay`, `discard_distilled_overlay`). 대기 중이 아닌 Overlay를 승인하거나 버리려 하면 조용히 넘어가지 않고 `DistilledOverlayNotPending`으로 실패한다(HTTP 409 `distilled_overlay_not_pending`). 새 실행은 아무도 결정하지 않은 앞선 제안을 버리고 대신한다. 대기 중인 제안은 저장소에서 읽어 `pendingDistilledOverlays`로 보여 주므로 앱을 다시 시작해도 남는다.
  - domain 페이지, 규칙, 용어, ADR은 `user` 노드를 인용해야 한다. 노트와 계획은 에이전트의 글이라 규칙의 근거가 되지 못하고, 그런 항목은 `skippedWithoutUserStatement`로 센다. assistant 발화는 입력에서 뺀다.
  - Knowledge 글은 모델이 `isReusable: true`로 표시한 것만 받는다. 릴리스, 검사 실행, 디버깅, 진행 보고 같은 사건은 `skippedNonReusableKnowledge`로 세고 올리지 않는다. 사건인지는 모델이 판정하므로 이 걸러내기는 사람의 승인을 대신하지 못한다.
  - 승인과 폐기는 앱의 HTTP 명령에만 둔다. 엔진 MCP의 `manage_knowledge_jobs`는 제안을 읽기만 한다. 에이전트가 자기 제안을 승인하면 사람의 승인이 뜻을 잃는다.
- 대체하는 결정: "위키 `Knowledge` 층 분리와 프로젝트 단위 위키·널리지 베이스 조회 API (2026-12-19)"와 함께 들어온 위키화 잡의 자동 승격.
- 남은 것: 이미 Base에 올라간 항목은 이 변경으로 지워지지 않는다. 결정으로 없앤 기능의 페이지를 낡음으로 표시하는 일, 제품의 개념 뼈대를 코드의 공개 면에서 제안하는 일은 하지 않았다. `WikiCompileState.completed.promotedRevision`은 잡이 승격하지 않으므로 지웠다. 이 필드를 필수로 읽는 T3 `v0.6.0`은 이 엔진의 작업 상태를 읽지 못하므로, 승인·폐기 버튼을 더한 T3와 함께 릴리스한다.

## 위키 이력은 더하기만 한다 (2026-12-21)

- 계기: 위키화 결과를 사람이 승인해야 Base에 들어가게 바꾸면서, 잘못 승인한 것을 어떻게 바로잡는지가 문제가 됐다. 처음 안은 승격을 되돌리는 revert였다. 사용자가 방향을 바꿨다: 이력을 더하기만 하면 복잡한 revert가 필요 없고, 정정과 "이력에서 정말 지워야 하는가"가 처음부터 구분된다.
- 확인한 것: Base는 Overlay 승격으로만 바뀌고, 승격된 Overlay의 항목을 지우는 코드는 없었다. 그래서 승격된 Overlay를 revision 순으로 늘어놓은 것이 이미 이력이었고, 정책으로 선언되거나 강제되지 않았을 뿐이다.
- 결정(사용자):
  - 승격된 Overlay와 그 항목은 고치거나 지우거나 더할 수 없다. SQLite 트리거가 막는다(`wikiHistoryAppendOnlyMigration`). 기억 노드의 `nodes_immutable`과 같은 방식이다.
  - 정정은 나중 승격이다. 이전 값으로 돌아가는 것도 그 값을 다시 쓰는 새 승격이라 revert 기능을 두지 않는다.
  - 이력에서 내용을 없애는 기능(graceful remove)은 만들지 않는다. 프로젝트를 지울 때만 이력이 함께 사라진다.
- `Wiki.readBaseAtRevision`은 그 revision까지의 승격을 다시 펼쳐 Base를 만들고, `Wiki.listEntryHistory`는 항목 하나의 변천을 준다. 테스트가 "최신 revision을 다시 펼친 것 = Base"를 고정한다.
- 위키 화면은 SQL이 만든다(사용자): 읽은 행을 애플리케이션에서 거르고 합치지 않는다. Base와 Goal Overlay를 합친 항목 집합, revision 시점의 항목 집합(키마다 마지막 승격, `row_number()`), 페이지별 규칙 묶음(`json_group_array`)을 쿼리가 돌려주고, 코드는 스키마로 디코드만 한다. 용어의 대소문자 비교는 SQLite `lower()`라 ASCII만 접는다. 기존 유일 색인과 승격의 삭제 조건도 같은 `lower()`를 쓴다.
- 뷰는 항목만 담는다(사용자): 읽은 항목을 `{ baseRevision, goalInstanceId, ...항목 }`으로 펼쳐 붙이면 타입은 모양만 맞추고, `goalInstanceId`는 "Overlay 없음"을 null로 실어 나른다. 그래서 `WikiView`는 항목만 담고, 읽기는 `readBase`·`readGoalView`·`readOverlayView`·`readBaseAtRevision`으로 나눴다. 어느 revision과 Overlay에서 읽었는지는 `readBaseRevision`·`activeOverlay`로 따로 묻는다. HTTP 응답은 이미 그 값을 뷰 바깥에 두고 있었다.
- 없는 Overlay는 오류다: `approveOverlay`와 `promoteOverlay`는 Overlay가 없으면 `Option.none` 대신 `OverlayNotFound`로 실패한다. 위키를 쓰지 않은 Goal의 병합은 merge queue가 그 오류를 받아 넘기고, 승인 요청은 `overlay_not_found`로 거절된다. `detectOverlayConflicts`는 활성 Overlay를 받는다. 승인이 세는 스펙 항목, 순수성 검사 대상, 충돌 키(단어사전의 codeTerm 키 포함)는 SQL이 고른다.
- Base를 Overlay와 같은 모양으로 둔다(사용자): 종류별 테이블 다섯 개(`wiki_domain_pages`, `wiki_domain_rules`, `wiki_knowledge`, `wiki_adrs`, `wiki_glossary`)를 `wiki_base_entries(kind, entry_key, entry JSON, changed_revision)` 하나로 옮기고 지웠다(`wikiBaseEntriesMigration`). 같은 위키를 두 모양으로 저장해 읽을 때마다 Base 행을 JSON으로 바꿔 합치던 쿼리가 행을 그대로 합치고, 승격은 종류별 분기 없이 Overlay 행을 지우고 복사하는 문장 두 개가 된다. 용어 code term 중복은 `lower(json_extract(entry, '$.codeTerm'))`의 부분 유일 색인이 막는다.
- 남은 것: 누가 승인했는지는 아직 기록하지 않는다. 승인하는 곳이 여섯 군데(사용자의 승인, Plan 시작, 계획자 도구, merge queue, 엔진 MCP)라 주체를 따로 정해야 한다. 이력을 읽는 HTTP API와 화면도 없다.

## Claude 구독 요청에서 Claude Code 위장 제거, Opus 5.6·Sonnet 5.6 추가 (2026-12-22)

- 계기: jcode가 2026-11-05 실측 뒤 Claude Code 위장을 걷어냈다(`1jehuang/jcode` `fd0ea5999`, `d84831699`). 우리 요청은 system 맨 앞에 "You are a Claude agent, built on Anthropic's Claude Agent SDK."를 넣었고, 모델은 이 문장을 믿고 자기가 Agent SDK로 만들어졌다고 답했다.
- 실측(2026-12-22, 이 기기의 Claude 구독, Claude Code 2.1.355 요청과 비교): Opus 5.6, Opus 5.5, Sonnet 5.6 모두
  - Claude Code 헤더(`claude-cli/...` User-Agent, `x-app`, `X-Stainless-*`, `X-Claude-Code-Session-Id`, browser-access, `claude-code-20250219` beta)와 SDK 문장이 없어도 200이고, 같은 7일 사용량 버킷으로 잡혔다.
  - billing 블록이 없으면 429 `rate_limit_error`다. 버전 문자열은 검사하지 않았다(`2.1.296`+`cch`, `2.1.355`, 틀린 지문 모두 200).
  - Opus 5.6과 Sonnet 5.6은 `thinking.type: disabled`를 400으로 거절하고 `block_binding`을 받는다.
- 결정: Anthropic 구독 요청은 billing 블록과 `oauth-2025-04-20` beta만 Claude Code와 맞춘다. User-Agent는 `context-agent`다. billing 블록은 현재 Claude Code 형식(`cc_version=<버전>; cc_entrypoint=sdk-cli;`, `cch` 없음)으로 보내고, 버전은 `claudeCodeVersion`을 새 모델이 나올 때 현재 릴리스로 올린다. Claude Code가 버전 뒤에 붙이는 메시지 지문(`2.1.355.433`)은 검사되지 않아 만들지 않는다.
- Opus 5.6, Sonnet 5.6을 모델 목록에 넣고 thinking을 끌 수 없는 모델로 다룬다. 계정 카탈로그의 기본 모델은 Opus 5.6이다(사용자 결정, 2026-12-22).
- 남은 것: OpenAI 구독 요청의 `originator: codex_cli_rs`는 이번에 실측하지 않아 그대로 둔다. Anthropic이 검사를 바꾸면 429가 바로 나므로 그때 이 실측을 다시 한다.

## 위키 용어를 하나로 맞춘다 (2026-12-21)

- 계기: 같은 개념이 코드·HTTP·MCP·화면에서 여러 이름으로 불렸다(사용자). 위키화 결과는 distilled overlay, `wiki-distill`, proposed entries, proposal로, 용어는 `GlossaryEntry`, `glossary_term`, `glossary`, `term`으로 섞였다. 변수와 SQL 별칭도 `o`, `e`, `row`, `cov`, `inter`처럼 무엇인지 드러나지 않았다.
- 결정(사용자): 코드와 HTTP·MCP 계약 이름을 함께 맞추고, DB에 저장된 값과 컬럼 이름은 그대로 둔다.
  - 위키 제안: `WikiProposal { proposalId, openedAt, entryCount }`, `pendingWikiProposals`, 명령 `approve_wiki_proposal` / `discard_wiki_proposal`, 거절 `WikiProposalNotPending`(HTTP 409 `wiki_proposal_not_pending`). 모델이 낸 항목은 후보(`DomainPageCandidate` 등)이고, 검사를 통과하면 제안이 된다.
  - 위키화 단계: `gathering` → `proposing` → `saving_proposal`. 잡은 승격하지 않으므로 `promoting`을 쓰지 않는다.
  - 항목 이름은 단수형 타입과 복수형 모음으로 맞춘다: `GlossaryTerm`/`glossaryTerms`, `KnowledgeArticle`/`knowledgeArticles`. `WikiView`, `WikiDiff`, `list_wiki` 응답의 `knowledge`, `glossary`가 이 이름으로 바뀌었다.
  - 승인(approve)은 스펙을 잠그거나 제안을 받아들이는 일, 승격(promote)은 Base에 반영하는 일이다.
- 이어서 맞춘 것(사용자): 제안은 id 접두사(`wiki-distill:`)가 아니라 `wiki_overlays.origin`(`goal` | `wiki_proposal`)으로 구분하고, 기존 제안 id는 uuid만 남긴다(`wikiProposalOriginMigration`, 승격된 이력을 고치는 동안만 더하기 전용 트리거를 내렸다 다시 만든다). 대기 중인 제안인지는 `Wiki.findPendingWikiProposal`이 SQL에서 origin과 상태로 고른다. 공유 노드 필터(`meaningfulNodeFilter`, `embeddedKindFilter`)와 그 쿼리의 별칭은 `node`, `node_vector`, `interpret_job`, `suppressed_node`다. `read_wiki_page`의 `kind`는 위키 항목 kind와 같은 `domain_page`, `adr`, `knowledge_article`이다.
- 그대로 둔 것: 저장된 kind 값(`glossary_term`, `knowledge_article` 등)은 이미 이 용어와 같다. 컬럼 이름 `goal_instance_id`는 제안의 id도 담지만 바꾸지 않았다.

## 위키는 필요한 것만 SQL로 골라 읽는다 (2026-12-22)

- 계기: 위키 도구와 화면이 뷰 전체를 읽은 뒤 앱에서 `filter`·`find`·집합 비교로 다시 골랐다(사용자: "전체적으로 다 불러온 뒤에 정제하는 거들을 정리"). 충돌 탐지는 프로젝트의 모든 Overlay 키를 읽어 `conflicts.ts`에서 판정했고, 프로젝트 위키 화면은 그것을 Overlay마다 되풀이했다. diff는 Base 뷰와 유효 뷰를 통째로 읽어 비교했다.
- 결정: 위키 서비스가 질문마다 좁은 조회를 둔다. 앱은 렌더링만 한다.
  - 충돌: `overlayConflictsOf` CTE 하나가 프로젝트의 활성 Overlay별 충돌을 낸다. `detectOverlayConflicts(projectId, goalInstanceId)`는 그 Goal 것을 정렬해 JSON 배열로, `listOverlays`는 Overlay마다 개수와 Goal의 대화를 함께 준다. `conflicts.ts`는 지웠다.
  - diff: `readOverlayChanges`가 활성 Overlay 항목을 Base 항목에 LEFT JOIN해 added·modified·removed·superseded를 낸다. Overlay만 Base와 다를 수 있으므로 두 뷰를 비교할 필요가 없다. 도메인 페이지 변경은 페이지 머리 항목으로 센다(규칙만 있는 페이지는 규칙 변경으로만 나온다). `wikiDiff(changes)`는 한국어 요약만 붙인다.
  - MCP: `list_wiki`는 `readWikiIndex`(본문 없이 제목·개수; 응답 필드 `ruleCount`, `glossaryTermCount`), `read_wiki_page`는 `findDomainPage`·`findKnowledgeArticle`·`findAdr`, `read_glossary`는 `readGlossaryTerms`(SQLite `lower`라 대소문자 무시는 ASCII만)로 읽는다.
  - provenance 챌린지(`listChallengedProvenance`), 계획 그래프의 accepted ADR(`listAcceptedAdrs`), 위키화 잡이 이미 있는 키(`readBaseKeys`)도 SQL에서 고르고, 대기 중인 제안 폐기(`discardPendingWikiProposals`)와 페이지 삭제 때 규칙 tombstone은 쿼리 하나로 한다.
- 그대로 둔 것: 위키 전체가 필요한 곳(`read_wiki` 에이전트 도구, 프로젝트 위키 화면의 뷰와 마크다운)은 뷰를 읽는다.

## 칸반도 필요한 것만 SQL로 골라 읽는다 (2026-12-22)

- 계기: 위키와 같은 정리(사용자: "전체적으로 다 불러온 뒤에 정제하는 거들을 정리")를 칸반에 한다. 사람 결정은 요청 하나를 읽을 때마다 실행·최신 사실·답·닫힘을 따로 읽었고(요청마다 쿼리 3개 넘게), 호출하는 쪽은 Goal의 요청을 모두 읽은 뒤 종류·상태로 세거나 걸렀다. 스케줄러는 Goal마다 일정과 의존 관계를 따로 읽었다(N+1).
- 결정:
  - 사람 결정: `decisionRequests` 하나가 요청을 한 행으로 모은다. 목록은 `json_group_array`로 한 번에 읽는다. 세기(`count`, `countOpen`), 종류별 닫기(`closeKinds`), 따르지 않은 답(`unfollowedAnswers`, `kanban_decision_followups` anti-join), 파일 겹침 답(`overlapChoice`), inbox 제목, 사실 추가(`INSERT … SELECT`)를 SQL로 한다. 읽지 못하는 행은 건너뛰지 않고 저장 실패로 알린다. `DecisionCloseScope`는 읽기에도 쓰이므로 `DecisionScope`로 이름을 바꿨다.
  - Goal 일정: 의존 관계(`dependenciesOf`), merge를 기다리는 의존(`unreleasedDependencies`, `waitingGoals`), 의존 설정의 검사(같은 프로젝트, `WITH RECURSIVE` 순환 검사)와 저장을 SQL로 한다. merge 상태가 기다림을 풀거나 끝났는지는 상태별 표 하나(`releasingMerge`, `settledMerge`)에서 앱과 SQL이 함께 읽는다. 기록 안 된 PR 표시와 upstream 알림은 `UPDATE` 하나다.
  - 실행 중인 보드: 대화·프로젝트·자기 제외·worktree 조건과 dead letter의 Goal·카드 조건을 SQL로 건다. 스케줄러의 Goal 순서는 `goalPlaces`(`row_number`) 하나로, 보드 일정 화면의 다른 Goal 목록은 `otherGoalsOf` 하나로 읽는다(Goal마다 4번 읽던 것).
- 그대로 둔 것: 저장소가 같은지(`goalsInRepositoryOf`)는 git으로 판정하므로 앱에서 고른다. 스케줄러가 기억하는 각 보드의 시작 가능한 카드는 메모리에 있다.

## t3code에서 서브에이전트를 자식 thread로 보인다 (2026-12-23)

t3code에서 엔진을 쓰면 부모가 띄운 일회성 서브에이전트가 도구 호출 한 줄로만 보여, 그 대화를 볼 곳이 없었다. 사용자는 구조를 t3code와 같게 가져가고, card 에이전트는 전용 화면이 있으므로 그대로 두기로 했다.

- 부모가 `run_subagent`와 `resume_subagent`로 띄운 서브에이전트만 t3code의 자식 thread가 된다. card 작업·검증·병합 에이전트는 Card agents 패널에 남는다.
- 브리지는 자식 대화의 글을 ACP로 중계하지 않는다. 도구 호출의 `_meta["context-agent"].subagent`에 일을 받은 서브에이전트의 id만 싣고, 포크가 그 id로 `GET /api/sessions/:session/subagents/:subagent`를 읽는다. 글과 상태가 이미 그 endpoint에 있고, card 에이전트 화면도 같은 endpoint를 읽는다.
- 자식 thread는 호출마다 하나다. 이름 있는 helper에게 다시 보낸 일도 새 자식 thread로 보인다. t3code의 자식 thread는 부모의 도구 호출 하나에 묶여서, 한 thread를 다시 쓰면 앞 호출의 지시와 결과를 덮어쓴다.

## 모든 대화가 단어사전 하나를 읽는다 (2026-12-23)

- 계기: 사용자가 단어사전 연동을 잘하고 싶고 지침에 직접적인 명령을 한 줄로 적고 싶다고 했다. 지금도 적용돼야 하는데 잘 안 되는 면이 있다고 했다. 실제로 일반 대화는 `project_terms`만 받고, 금지어가 있는 위키 단어사전은 카드 에이전트만 받았다. 용어가 없는 프로젝트의 대화는 저장하라는 지시를 도구 설명에서만 봤고, `save_project_terms`는 지금까지 19번만 불렸다.
- 결정: run은 두 사전을 한 목록 `[Project glossary]`로 받는다. 채팅, 서브에이전트, 카드 에이전트, 검증자가 같은 목록을 읽는다. 저장은 전처럼 따로 한다(2026-12-18 결정). 합치는 것은 `Wiki.readProjectGlossary` 쿼리 하나다.
  - 둘 다 가진 낱말은 한 줄이다. 뜻은 저장된 용어의 것을 쓴다. 사용자가 대화에서 바로 고칠 수 있는 쪽이기 때문이다. 금지어는 둘을 합친다.
  - 대화에 Goal이 있으면 그 Goal의 활성 Overlay를 얹어 읽는다. 그래서 카드 메시지의 위키 요약에서는 단어사전을 뺐다. 두 곳에 두면 Base와 Overlay의 뜻이 어긋날 수 있다.
  - 목록 앞에 명령을 적는다: 사전의 낱말을 쓴다, 새 낱말은 뜻과 함께 제안해 확인받은 뒤에만 저장한다, 다른 뜻으로 쓰이면 말한다. 사용자가 직접 말한 낱말과 뜻은 이미 확인된 것이다. 처음에는 "뜻을 정해 바로 저장한다"였으나 사용자가 바로잡았다("사전의 낱말을 사용하고, 새 낱말은 확인받아라"). 바로 저장하던 때는 모델이 지은 이름을 묻지 않고 사전에 넣었다(`glossary-confirm` 0/4). 코드나 문서에서 찾은 뜻도 확인 전에는 제안이다. Goal을 정할 때도 같다. 서브에이전트는 사용자에게 물을 수 없으므로 `save_project_terms`를 받지 않는다. 저장 도구가 있는 run은 사전이 비어도 저장하라는 줄을 받는다.
  - `project_terms`에 `forbidden_synonyms`를 더했다. 전에는 대신하는 낱말을 뜻 안에 적었다.
  - 뜻을 찾은 곳(`source`, `reference`)은 프롬프트에 싣지 않는다. 용어 40개인 프로젝트에서 14,328자가 10,957자로 준다. `save_project_terms`의 응답도 근거와 목록 전체를 돌려주지 않고, 저장한 낱말과 목록의 개수만 준다(사용자: 근거까지 응답에 나오면 어색하다). 근거는 DB에만 남는다.
- 버린 안: 긴 사전은 줄여서 싣고, 나머지 뜻은 도구로 찾으며 skill router 모델이 목록에 없는 말과 뜻이 같은 용어를 고르기(사용자가 물은 안). 만들어서 재 봤다(`eval/tool-use.ts`, claude-opus-5.5, 항목마다 4번). 낱말만 실으면 뜻을 묻는 `glossary-meaning`이 4/4에서 2/4로, 첫 문장까지 실으면 뒤 문장을 묻는 `glossary-detail`이 4/4에서 1/4로 떨어졌다. 모델은 잘린 뜻을 찾지 않고 파일과 기억을 뒤졌다. 목록은 run마다 같아 프롬프트 캐시에 들어가므로, 줄여서 얻는 것보다 잃는 것이 크다.
- 남은 것: 저장 지시의 효과는 실사용 기록으로 봐야 한다. 평가 항목 `glossary-save`는 바꾸기 전에도 4/4였다. 로컬 모델로는 재지 않았다. 외부 에이전트는 "Claude와 Codex도 같은 단어사전을 읽는다 (2026-12-23)"에서 정했다. 사용자가 직접 보고 고치는 화면도 없다.

## 기본 지침은 짧게 두고 파일로 바꾼다 (2026-12-23)

- 계기: 사용자가 jcode처럼 시스템 프롬프트를 짧게 가져가고, 지침을 직접적인 명령 한 줄로 적고 싶다고 했다. 지금 지침은 기억의 근거 규칙과 도구 설명이 대부분이고, 맡은 일을 끝까지 하라거나 짧게 답하라는 지침은 없었다. 직접적이지 않은 안내는 잘 지켜지지도 않았다. 스킬을 찾아 읽으라는 137토큰짜리 문단을 두고도 스킬이 맞는 일의 절반은 스킬을 읽지 않고 되물었다.
- 결정: 일하는 방식을 적은 기본 지침(`agent/base-prompt.ts`)을 다섯 줄로 새로 두고, 나머지 안내는 짧은 명령으로 줄인다.
  - 사용자가 파일로 바꾼다. `system-prompt.md`는 기본 지침을 대신하고(프로젝트 `.agents/`, 저장 폴더, 내장 순서), `prompt-overlay.md`는 뒤에 덧붙인다(둘 다 있으면 둘 다).
  - 파일로 바뀌는 것은 기본 지침뿐이다. 도구가 하는 일, 권한 모드, 무엇이 근거이고 승인인지는 늘 싣는다. 지침을 바꾼 프로젝트에서도 엔진의 규칙은 사실이어야 하기 때문이다.
  - 도구 설명에 이미 있는 말은 뺀다("규칙은 한 곳에만 둔다"). 기억 안내 448 → 240토큰, 작업 공간 653 → 515, 서브에이전트 301 → 201, 스킬 137 → 73, `web_fetch` 101 → 46이다. 기본 지침 121토큰을 더하고도 첫 요청의 시스템 프롬프트가 약 1,740에서 1,300으로 준다.
- jcode에서 가져오지 않은 것: "Commit as you go"(커밋은 사용자가 시킬 때만), "avoid asking"(답에 따라 일이 달라지면 묻는다).
- 측정(`eval/tool-use.ts`, claude-opus-5.5, 전후를 동시에): `skill-by-description`이 6/13에서 10/10이 됐다. 나머지 12항목은 전과 같고(항목마다 4~10번), 답은 12항목에서 짧아졌다. 처음 쓴 "되돌릴 수 없는 일은 멈추고 물어라"는 지워 달라고 한 파일도 지우지 않은 일이 있어, 사용자가 시키지 않은 단계에만 묻도록 고쳤다.
- 평가의 MCP 항목은 `run_code` 프로그램 안에서 부른 도구를 세지 않아 실패로 나왔다. 이제 센다.
- 남은 것: 로컬 모델과 여러 파일을 고치는 긴 작업으로는 재지 않았다.

## 에디터에 실행 중인 명령과 도구의 대상을 보인다 (2026-12-23)

t3code에서 `run_command`가 도는 동안 제목이 "명령 실행"뿐이라 무슨 명령인지 알 수 없었다. 명령이 오래 걸리면 멈춘 것과 구별되지 않았다. 도구의 인자는 `script`인데 제목은 `command`만 읽었고, `rawInput`은 JSON 글이라 t3code가 그 안의 `command`를 읽지 못했다.

- 제목은 스크립트에서 주석과 빈 줄을 뺀 첫 줄이다. 실행할 것이 없으면 "명령 실행"으로 둔다.
- `rawInput`은 스크립트 전체를 `command`로 담은 객체다. t3code가 다른 ACP 에이전트의 명령을 읽는 이름이라 포크는 고치지 않는다. 실행 중인 호출, 승인 요청, 다시 불러온 대화가 같은 모양이다.
- 도구의 인자 이름 `script`는 바꾸지 않는다. 모델에 보이는 계약과 저장된 호출이 그 이름을 쓴다.
- 다른 도구도 같은 까닭으로 상세가 없었다. t3code에 저장된 엔진 도구 호출의 입력이 모두 `{}`였다. `rawInput`은 모든 도구에서 인자 객체다. `run_code`의 프로그램도 `command`로 준다.
- 제목이 도구 이름(`update_memo`, `web_fetch`)뿐이던 도구에 제목을 주고, 대상이 있으면 뒤에 붙인다. MCP 도구는 질의만 보이고 도구 이름이 사라지던 것을 이름과 함께 보인다.
- t3code는 `search`를 파일 검색("Searched …")으로 보인다. 그래서 기억 검색과 skill 찾기는 `other`, 근거 추적은 `read`로 알린다.
- 실행 중 출력은 아래 "에디터에 도구의 출력을 t3code의 다른 에이전트처럼 보인다 (2026-12-23)"에서 정한다.

## 자동 compaction은 t3code와 같은 기준을 따른다 (2026-12-23)

사용자가 자동 compaction을 t3code와 같은 정책으로 하라고 정했다. t3code는 창에서 33,000 토큰을 남긴 자리에서 compaction하고, 그 자리와 진행을 화면에 보인다.

- 오래된 메시지는 `창 − 33,000`을 넘을 때 뺀다(200k → 167k, 1M → 967k). 창의 55%와 128,000 중 작은 값이던 기준을 대신한다("컨텍스트 표시는 오래된 메시지를 빼기 시작하는 지점으로 경고한다 (2026-11-21)"). 작은 창에서는 창의 1/5을 남긴다.
- compaction한 요청은 그 기준의 절반과 64,000 중 작은 값까지 내린다. 1M 창에서 절반은 너무 크다.
- 뺀 부분은 모두 요약한다. 요청 하나에 한 부분만 요약하던 것("긴 run의 앞 step은 run 안에서 요약한다 (2026-11-05)")은 빼는 양이 작을 때의 규칙이었다.
- run 뒤에 미리 만드는 요약은 이 기준의 50%부터 시작한다(전에는 창의 25%). 뒤에서 미리 요약하는 것은 그대로 둔다.
- compaction의 시작과 끝을 이벤트로 알리고, 브리지가 `compaction_update`와 `autoCompactThreshold`로 t3code에 넘긴다.
- 서브에이전트의 120,000 상한은 그대로다. t3code에는 그에 맞는 정책이 없다. ("컨텍스트 엔진을 바꿔 끼운다 (2026-12-23)"가 바꿨다.)
- 대가: 창이 1M인 모델은 요청 하나가 967k까지 커질 수 있다. 한도를 더 빨리 쓴다.

## 에디터에 도구의 출력을 t3code의 다른 에이전트처럼 보인다 (2026-12-23)

- 도는 명령의 출력을 1초마다 보낸다. 끝난 줄만 보낸다. 줄 중간에서 끊긴 비밀은 가릴 수 없다. 모델의 결과와 저장된 대화는 바뀌지 않는다. `run_code` 안의 호출은 실시간으로 보이지 않는다.
- 결과는 모델이 읽는 JSON 대신 글로 보인다. 명령은 출력과 종료 코드, 파일은 본문, 검색은 `path:line:text`다.
- 성공하지 못한 명령은 `failed`로 보인다. 모델에게는 전과 같이 정상 결과다.
- 웹 검색은 `search`와 `variant: "web_search"`로 알린다. t3code가 질의를 제목 뒤에 붙이므로 제목에는 질의를 넣지 않는다.
- 파일 변경의 승인 요청은 `rawInput`을 글로 둔다. 객체로 주면 t3code가 같은 파일을 둘로 센다.

## run 중에 요약을 미리 쓰고, 쉬는 대화는 t3code가 compaction한다 (2026-12-23)

사용자가 background compaction과 idle compaction도 원했다. compaction이 시작되면 요약이 끝날 때까지 요청이 멈췄고, t3code의 idle compaction은 Claude 대화에만 있었다.

- run이 도는 동안 요청이 기준의 50%(`summaryStartPercent`)를 넘으면 뺄 부분을 뒤에서 요약해 둔다. 요청은 기준을 넘을 때까지 바꾸지 않는다. 먼저 바꾸면 캐시를 다시 쓴다.
- 기준을 넘었을 때 요약으로 충분히 줄어 있으면 새 요약을 기다리지 않는다. "충분히"는 남기는 크기와 기준의 중간이다. 남기는 크기까지 고집하면 그 사이에 늘어난 만큼을 또 요약하며 기다린다.
- 서브에이전트에는 하지 않는다. 120,000 상한을 어떻게 할지 사용자가 정하지 않았고, 상한에 닿지 않고 끝나는 서브에이전트가 많아 요약이 버려진다. ("컨텍스트 엔진을 바꿔 끼운다 (2026-12-23)"가 바꿨다.)
- idle compaction은 엔진이 따로 하지 않는다. 프롬프트 캐시가 만료될 시각(`promptCacheExpiresAt`)을 알리고, t3code가 Claude와 같은 설정으로 `/compact`를 제안하거나 보낸다. (엔진도 돌아온 대화의 첫 요청을 줄인다. "컨텍스트 엔진을 바꿔 끼운다 (2026-12-23)")
- t3code Labs의 "Background compaction" 스위치는 Claude의 것이라 엔진의 미리 요약하기를 끄지 않는다. 엔진의 `summaryStartPercent`를 따른다.
- 도는 명령의 출력은 첫 1분 동안 0.25초마다, 그 뒤에는 1초마다 보낸다("에디터에 도구의 출력을 t3code의 다른 에이전트처럼 보인다 (2026-12-23)"의 1초를 바꾼다). 보낸 출력은 run 기록에 남으므로 긴 명령에서는 줄인다. 줄바꿈 없이 `\r`로 다시 쓰는 진행 표시도 줄 끝으로 본다.
- 백그라운드로 넘어간 명령은 JSON 대신 "백그라운드에서 계속 실행 중"으로 보인다.
- 종료 코드 1이 답인 명령(`grep`, `diff`, `test`)은 t3code 포크가 실패로 보이지 않게 한다. 엔진은 종료 코드를 그대로 알린다.

## 컨텍스트 엔진을 바꿔 끼운다 (2026-12-23)

사용자는 긴 대화를 줄이는 방식을 바꿔 끼울 수 있기를 원했다. 지금까지는 대화와 서브에이전트가 각자 `compactionHook`에 예산과 요약기를 넣어 만들었고, 그래서 서로 다르게 줄였다.

- 대화, 서브에이전트, 카드 에이전트는 `ContextEngine`에만 묻는다. 엔진은 run의 요청 고르기(`startRun`), run 뒤에 할 일(`afterRun`), `/compact`(`compactNow`), 줄이기 시작하는 크기(`compactsAt`)를 정한다. 저장된 대화는 어느 엔진도 바꾸지 않는다.
- 엔진은 둘이다. `summary`는 지금까지의 방식이고 기본값이다. `memory`는 요약 모델을 부르지 않는다. 뺀 부분 자리에 사용자 말, 기억 검색 단서, 다시 읽을 위치를 두고 나머지는 모델이 기억 도구로 다시 읽는다. 다른 엔진이 써 둔 요약이 있으면 그것은 쓴다.
- 설정 `contextEngine` 하나로 고르고, 다음 run부터 따른다. 외부 에이전트는 `update_engine_settings`의 `context_engine`으로 바꾼다. `memory`가 답의 질에서 나은지는 재지 않았다. 그래서 기본값으로 하지 않는다.
- 서브에이전트의 120,000 상한("서브에이전트 요청은 provider가 센 12만 토큰 아래에 둔다 (2026-12-08)")을 없앤다. 사용자가 서브에이전트도 메인 대화와 같아야 한다고 정했다. 예산도, 미리 쓰는 요약도 같다. 대가: 창이 큰 모델에서는 단계마다 더 큰 요청을 보낸다. 2026-12-08에는 상한이 비용을 약 9% 줄인다고 셈했다.
- 쉬었다 돌아온 대화는 엔진이 줄인다. 앞 요청이 provider 캐시에서 사라졌을 시각이 지났으면 첫 요청을 200,000 토큰 아래로 둔다. 어차피 전부 다시 쓰는 요청이라 줄여도 잃는 캐시가 없다. 시계를 걸어 두고 미리 줄이지는 않는다. 돌아오지 않는 대화의 요약이 버려진다. 만료 전에 줄이는 t3code의 설정은 그대로 두며, 둘이 함께 있어도 이미 줄어든 대화는 다시 줄지 않는다.
- 요약이 상한보다 길면 줄 끝에서 자른다. 전에는 줄 중간에서 말없이 잘렸다.

## 용어 대응표는 시스템 프롬프트에 둔다 (2026-12-23)

대응표를 대화 쪽으로 옮기면 용어가 바뀔 때 시스템 프롬프트의 캐시를 지킬 수 있다. 실제 사용 기록에서 얼마나 되는지 쟀다.

- 약 세 달 동안 용어 목록은 17번 바뀌었다. 살아 있는 캐시를 그 때문에 다시 쓴 run은 많아야 13번, 약 150만 토큰이다. 메인 대화 비용의 약 0.08%다.
- 옮기면 compaction 때마다 대응표를 다시 넣어야 하고, 대화에 낡은 대응표가 남는다. 얻는 것이 그만큼이 안 되므로 옮기지 않는다.

## Claude와 Codex도 같은 단어사전을 읽는다 (2026-12-23)

사용자는 t3code의 다른 에이전트도 같은 사전으로 일해야 기능이 완결된다고 했다. 지금까지 Claude Code와 Codex는 `read_glossary`를 스스로 불러야 위키 단어사전만 봤고, 확인받은 낱말을 저장할 수 없었다.

- 엔진이 글을 만들고 t3code가 싣는다. `GET /api/projects/glossary?folder=`가 엔진 대화가 받는 `[Project glossary]`와 같은 글을 준다. 지시와 목록의 모양이 한 곳에만 있어 서로 어긋나지 않는다.
- 도구로 찾게 하지 않고 처음부터 싣는다. 찾게 하면 모델이 찾지 않는다는 것을 이미 쟀다("모든 대화가 단어사전 하나를 읽는다 (2026-12-23)").
- 새 낱말은 엔진 MCP의 `save_project_terms`로 저장한다. 엔진 대화와 같은 저장이고, 사용자가 확인한 뒤에만 부르라는 설명도 같다.
- 밖의 대화에는 Goal이 없으므로 Overlay를 얹지 않고 프로젝트의 것만 준다.
- MCP 서버의 `instructions`에 싣는 안은 버렸다. 서버는 대화의 폴더를 모르고, 클라이언트가 긴 글을 자를 수 있다.

## 위키는 하나로 보이고 단어사전은 사용자가 고친다 (2026-12-23)

사용자가 위키 화면에서 두 가지를 지적했다. 위키는 프로젝트마다 하나인데 select에 여러 개가 보이고, 단어사전을 고칠 수 없었다. select에 나온 것은 문서가 아니라 Overlay였다. 이미 승격되었거나 버린 것까지 나왔고, 그런 것을 고르면 모두 같은 Base가 보였다. 또 화면은 위키 단어사전만 보여서, 모델이 읽는 저장된 용어(`project_terms`)는 어디에도 보이지 않았다.

- 화면은 언제나 Base를 보인다. 결정을 기다리는 제안과 진행 중인 Goal의 변경은 바뀌는 내용만 따로 보이고, 승격된 것은 변경 이력으로 보인다.
- `GET /api/projects/:project/wiki`의 `glossary`는 run이 읽는 것과 같은 합친 목록이다. 사용자가 보는 것과 모델이 읽는 것이 같다.
- `POST /api/projects/:project/glossary`로 낱말을 더하고 고치고 뺀다. 사용자가 직접 쓴 것이 곧 확인이므로 승인을 다시 받지 않는다.
- 고친 낱말은 한 곳에만 남긴다. 코드 이름이 있으면 위키, 없으면 저장된 용어다. 두 곳에 있던 낱말을 고치면 다른 쪽은 지운다. 그러지 않으면 저장된 뜻이 위키에서 고친 뜻을 가린다.
- 위키 단어사전의 변경은 origin이 `user_edit`인 Overlay를 열어 바로 승격한다. Base를 직접 고치면 변경 이력에 남지 않고, 같은 낱말을 바꾸는 Goal이 충돌을 알 수 없다.
- 저장소를 하나로 합치는 안은 버렸다. 위키 항목에는 코드 이름이 꼭 있어야 하고 인터페이스 검사가 그 이름을 쓴다. 대화가 저장하는 낱말에는 코드 이름이 없는 것이 많다.
- 문서와 ADR은 아직 읽기만 한다. Goal의 검사 기준이라, 직접 고칠 때 진행 중인 Goal을 어떻게 할지 먼저 정해야 한다.

## 등록된 모델은 엔드포인트를 기다리지 않고 답한다 (2026-12-23)

t3code의 계정 화면과 상태 확인이 매번 10초 넘게 걸린 기록이 있었다. `/api/models`가 호환 엔드포인트의 등록 모델을 답하기 전에 매번 그 서버의 `/models`를 읽었고, 서버가 답하지 않으면 연결이 끊길 때까지 기다렸다. 어느 서버였는지는 기록에 남지 않았다.

- 목록은 저장된 모델을 바로 답한다. 엔드포인트가 공개한 추론 단계와 이미지 입력은 답한 뒤에 다시 읽고, 달라졌을 때만 `models` 변경을 알린다. 역할 모델을 고를 때의 검사도 저장된 것으로 한다.
- 같은 답은 30초에 한 번만 다시 확인한다. 알림을 들은 클라이언트가 목록을 다시 읽으므로, 답이 번갈아 바뀌는 서버에서는 끝없이 돌 수 있다.
- `GET /api/models/selection`은 전역 선택만 답한다. 사용자는 목록 화면이 모델 목록까지 읽을 이유가 없다고 했다. 지금까지는 현재 선택을 알려면 공급자마다 모델 목록을 읽어야 했다.

## 거절된 `/compact`는 실패한 compaction으로 알린다 (2026-12-23)

ACP의 명령은 거절되면 이유를 글로 답하고 prompt를 정상으로 끝낸다. t3code는 쉬는 대화에 `/compact`를 스스로 보내고, 정상으로 끝난 prompt를 줄어든 대화로 읽는다. 그래서 거절된 compaction이 "압축됨"으로 남았다.

- compaction을 읽는 클라이언트에는 `failed`인 `compaction_update`를 함께 보낸다.
- prompt를 오류로 끝내는 안은 버렸다. t3code가 공급자 장애로 보고 그 뒤에 기다리는 사용자 메시지까지 멈춘다.

## 모델이 읽을 수 있는 길이를 넘은 요청은 한 번 줄여 다시 보낸다 (2026-12-23)

코드 리뷰에서 나왔다. 자동 compaction 기준이 `창 − 33,000`으로 올라가 여유가 줄었는데, 대화의 첫 요청과 서브에이전트는 시스템 프롬프트와 도구 정의의 크기를 모른 채 메시지만 셌다. provider가 길다고 거절하면 run이 그대로 실패했다.

- provider가 센 값이 아직 없으면 시스템 프롬프트와 도구 정의를 어림해 기준에서 뺀다. 센 값이 오면 그것을 쓴다. 서브에이전트도 같은 훅을 쓰므로 따로 넘길 것이 없다.
- 거절이 길이 때문이고 답이 시작되지 않았으면, 거절된 요청의 3/4 아래로 줄여 한 번만 다시 묻는다. 또 거절되면 run은 `context_limit_exceeded`로 끝난다. 3/4은 우리 어림이 1/3까지 모자라도 들어가는 크기다.
- 길이 거절에는 공통된 상태나 오류 종류가 없어 provider의 말로 가린다(`saysContextLimit`). 모르는 말로 거절하는 서버에서는 전처럼 실패한다.

## 도는 명령의 출력은 마지막 것만 run 기록에 남긴다 (2026-12-23)

출력 이벤트는 호출의 출력 전체(최대 4,000자)를 다시 말하는데 run 기록은 모두 남겼다. 30분 도는 명령 하나가 약 2,000개를 남긴다. 이제 같은 호출의 새 출력이 오면 앞 항목을 비운다. 항목은 지우지 않는다. 그 자리에서 이어 읽던 화면이 자리를 잃는다. 기록이 없는 별도 통로로 보내는 안은 버렸다. 다시 연결한 화면이 다음 출력까지 빈 채로 남는다.

## 단어사전은 사용자가 본 낱말만 고친다 (2026-12-23)

편집 중에 대화나 Goal이 같은 낱말을 바꾸면 사용자의 저장이 그것을 말없이 덮었다. 명령에 사용자가 읽은 낱말(`asRead`)을 함께 보내고, 지금과 다르면 `glossary_word_changed`로 거절한다. 없으면 전처럼 받는다. 이미 나간 t3code가 보내지 않는다.

## 가져온 대화는 가져온 뒤에 해석한다 (2026-12-24)

해석(정정·철회·주제 연결)은 앱의 run이 끝날 때만 돌았다. t3code에서 Claude Code나 Codex로만 일하면 대화는 5분마다 들어오지만 해석은 시작되지 않는다. 12월 22일 14:41 UTC의 마지막 해석 뒤 28시간 동안 가져온 사용자 발화 114개가 한 번도 시도되지 않은 채 남아 있었다. 그동안 find_memory는 사용자가 바꾼 결정을 바뀌지 않은 것으로 보여 준다.

- 가져오기 pass가 node를 쓰면 색인한 뒤 기다리는 해석을 실행한다. run 뒤와 같은 함수이고 한 번에 5배치(40개)까지다.
- 해석은 다음 pass를 막지 않는다. 앞 해석이 아직 돌면 새로 시작하지 않는다.
- "가져온 발화 해석"을 끄면 하지 않는다. CLI의 가져오기는 전과 같다.
- 기다리는 곳이 없는 일이라 실패는 경고로, defect는 오류로 로그에 남긴다.
- 받아들인 것: 앱에서 대화하지 않아도 선택한 모델을 부른다. 설정이 말하던 대로다. 발화마다 한 번 해석하는 것은 전과 같다.
- 남은 발화를 한 번에 모두 비우는 안은 버렸다. 처음 가져올 때 수천 개를 이어서 부른다.

## 에디터에는 실행이 왜 실패했는지 모두 보낸다 (2026-12-24)

사용자가 t3code에서 "Provider turn failed."만 보고 원인을 알 수 없었다. 기록된 실패 18건의 원인은 요청 제한(429), 로컬 모델 서버의 연결 끊김, 403이었다. t3code가 브리지의 오류 내용을 버린 것이 가장 컸고, 엔진에도 빠진 것이 둘 있었다.

- 호환 모델의 연결이 끊기면 구독 모델과 같은 코드(`provider_interrupted`, 보내지 못했으면 `provider_unreachable`)를 단다. 지금까지는 코드가 없어 "응답하는 중에 오류가 났습니다."로 보였고, 구독 모델과 달리 스스로 이어 가지도 않았다("끊긴 실행은 사람에게 묻지 않고 이어 간다").
- 엔진이 스스로 시작한 run이 실패하면 `_context-agent/work`의 `idle`에 그 오류를 싣는다. 지금까지는 에디터에 완료로 보였다.
- 실패를 답 글로 보내는 안은 버렸다. 모델이 한 말처럼 남고, 에디터가 실패한 turn으로 다루지 못한다.

## lazy 도구를 열어도 Claude 요청의 앞부분은 그대로다 (2026-12-24)

lazy 도구를 하나 열면 다음 요청의 `tools`에 그 schema가 더해졌다. `tools`는 요청의 맨 앞이라 두 가지를 잃었다.

- 프롬프트 캐시 전체. 12월 10일부터 2주 동안 메인 대화에서 13번(캐시 쓰기 약 91만 토큰, 메인 전체의 21%), 서브에이전트에서 약 148번(약 700만 토큰, 29%) 다시 썼다.
- 그때까지의 추론. Opus 5.5·5.6, Sonnet 5.5·5.6, Haiku 5.5, Fable 5.1·5.2의 thinking은 앞의 `tools`·system·메시지가 그대로일 때만 유효하고, 우리는 무효가 된 블록을 버리게 보낸다(`drop_block`). Sonnet 5.5와 Haiku 5.5에는 이 값을 보내지 않고 있었다.

결정: Anthropic 구독 모델에는 run의 lazy 도구를 모두 처음부터 `defer_loading: true`로 싣는다. Anthropic은 이런 도구를 discovery의 답이 `tool_reference`로 가리킬 때까지 모델에 보이지 않고, 캐시와 추론 검사의 앞부분으로도 세지 않는다. 도구 목록은 대화 내내 같다.

- 저장하는 discovery의 답은 전과 같고 보낼 때만 참조로 바꾼다. 다른 provider로 옮겨도 읽힌다. 찾은 도구와 못 찾은 이름이 섞인 답에서는 못 찾은 이름이 빠진다. 참조와 글을 섞은 결과는 문서에 없다. 기록에서 178번 중 5번이었다.
- 이름으로 바로 부른 도구의 schema는 다음 요청에도 보이지 않으므로, 인자가 틀리면 거절에 schema를 붙인다.
- Anthropic이 이 필드를 거절하면 도구를 모두 보통 도구로 실어 다시 보내고, 그 run은 끝까지 그렇게 보낸다. 거절하는 기능이 여럿이면 하나씩 빼며 보낸다.
- 미뤄 둔 도구의 schema도 Anthropic이 검사한다. MCP 도구 하나의 schema가 틀리면 그 도구를 열지 않아도 요청 전체가 400이다. JSON Schema로 적힌 도구의 맨 위 `anyOf`·`oneOf`·`allOf`는 처음부터 설명 글로 옮긴다. 다른 이유로 거절되면(실제로 본 것은 tuple `items`) 그 run에서는 이런 도구의 schema를 모두 설명 글로 옮겨 다시 보낸다. 인자는 어느 쪽이든 원래 schema로 검사한다.
- discovery의 설명에 적는 도구 이름은 정렬한다. MCP 서버가 목록을 다른 순서로 답해도 앞부분이 그대로다.
- 실제 Sonnet 5.6에서 확인했다. 도구를 찾고 쓰는 네 요청이 모두 200이었고, 버려진 thinking은 없었고, 캐시 읽기는 0 → 7,499 → 7,716 → 7,948 토큰이었다. 전의 방식으로 보내면 추론의 앞부분이 달라졌다는 헤더가 왔다.
- OpenAI, 호환 서버, 외부 에이전트는 전과 같다.

버린 안:

- 이름으로 부른 도구나 압축으로 discovery의 답이 잘린 도구를 보통 도구로 올리기. 올리는 순간 앞부분이 바뀐다. 모델이 다시 discovery를 부르면 된다.
- 도구를 시스템 메시지로 더하는 `tool_addition`. 베타이고 Opus 4.5~4.7, Haiku 4.5 등은 받지 않는다.
- lazy를 없애고 모두 싣기. 첫 요청이 다시 커진다("드물게 쓰는 도구 네 개도 lazy로").
- Goal의 단계가 바뀌어도 도구 목록을 같게 두기. 단계마다 줄 수 있는 도구가 다르고, 단계는 Goal 하나에 몇 번만 바뀐다.

## 진행 메모는 한 번 놓은 자리에 둔다 (2026-12-24)

진행 메모는 저장하지 않고 요청마다 맨 끝에 붙였다. 다음 요청에서는 그 자리에 모델의 답이 오고 메모는 다시 끝으로 간다. Opus 5.5·5.6, Sonnet 5.5·5.6, Fable 5.1·5.2의 thinking은 앞의 메시지가 그대로일 때만 유효하므로, 메모 뒤에 나온 추론이 바로 다음 요청에서 버려졌다. 우리는 `drop_block`으로 보내서 오류도 없었다.

- 다음 요청의 입력이 직전 출력만큼도 늘지 않은 단계(추론이 버려진 표시)를 11월 13일부터 셌다. Opus 5.5 서브에이전트는 메모가 있으면 665단계의 28.1%, 없으면 7,266단계의 0.2%였다. 메인 대화는 26.8%(678단계)와 0.4%(760단계)였다. 직전 출력이 1,500토큰을 넘는 단계만 보면 서브에이전트 74.7%, 메인 54.2%다.
- 이 검사가 없는 Sonnet 5는 메모가 있어도 0%였다(80단계).
- 메모를 쓰는 것은 길고 어려운 run이다. 가장 오래 생각해야 할 run이 단계마다 앞의 추론을 잃었다.

결정: 메모를 compaction hook이 넣고, 넣은 자리에 그대로 둔다("진행 메모 앞에 캐시 지점을 둔다"(2026-12-08)를 이것으로 바꾼다).

- `update_memo`의 답은 이미 메모 전체를 돌려준다. 요청에 마지막으로 보인 메모가 지금 메모와 같으면 아무것도 넣지 않는다.
- 다르거나 없으면(압축이 그 답을 뺐을 때, 새 대화가 이어받았을 때, 사용자가 항목을 정정했을 때) 메모를 메시지로 한 번 넣는다. 다음 요청들은 앞 요청에 덧붙이므로 그 자리가 바뀌지 않는다.
- run을 시작하는 메시지가 새로 왔으면 그 앞에 넣는다. 모델은 메모가 아니라 새 지시에 답한다(12월 6일에 메모에만 답하고 끝낸 카드가 있었다).
- 메모는 압축에서 빠지지 않는다는 규칙(2026-11-13)은 그대로다. 토큰 추정에 메모도 들어간다.
- 항목은 다른 기억처럼 비밀값을 가린 글로 저장한다. 도구의 답은 전부터 가려졌지만 저장한 글은 원문이라, 둘이 다르다고 보고 원문이 담긴 메모를 고칠 때마다 다시 넣었다.
- 사용자가 정정한 항목은 `update_memo`의 답에도 표시한다(`changedByUser`). 표시가 없으면 답이 지금 메모와 달라 고칠 때마다 메모가 하나씩 더 들어갔다.
- 요청에만 붙는 메시지가 없어져 `perRequest`와 그 앞에 캐시 지점을 두던 코드를 지운다.

받아들인 것: 메모가 늘 맨 끝에 있지 않다. 긴 run에서는 마지막으로 고친 자리에 있다.

버린 안:

- 요청마다 메모를 끝에 더하고 지우지 않기. 앞부분은 지켜지지만 메모가 단계 수만큼 쌓인다.
- 메모를 시스템 프롬프트에 두기. 메모를 고칠 때마다 앞부분 전체가 바뀐다.
- Anthropic의 turn-scoped system 메시지(`clear_at`). 베타이고, 지난 메시지도 모두 계속 보내야 한다.

## 브리지는 끊긴 run 스트림을 이어 읽는다 (2026-12-24)

맥 스튜디오의 t3code에서 실패로 보인 turn이 앱에서는 계속 돌고 있었다(16:28:09, 16:36:52 UTC의 실패 둘, 그 run은 16:41:14에 `completed`). 브리지의 오류는 "앱에 연결하지 못했습니다."였고, 두 번 모두 마지막 이벤트에서 약 300초 뒤였다. Node의 fetch는 300초 동안 아무것도 오지 않는 응답을 끊는데, run 스트림은 변경 스트림과 달리 heartbeat가 없다.

- run 스트림이 연결 문제로 끊기면 브리지가 마지막으로 보낸 이벤트 다음부터 다시 읽는다. 실패는 다시 읽기를 시작하지 못할 때만이다. 모델과 상관없다.
- run 스트림에 heartbeat를 넣는 것만으로는 다른 이유로 끊긴 연결을 막지 못해 고르지 않았다.
- 2026-12-25에 고쳤다: 다시 읽기를 시작하지 못해도 앱이 답하면 실패가 아니다(아래 "앱이 답하는 동안에는 조용한 run을 계속 다시 읽는다").

## 진행 메모의 근거는 호출을 인용해서 댄다 (2026-12-24)

2026-11-13 결정은 메모의 근거를 tool call id로 대게 했다. 그런데 모델이 보는 대화에는 그 id가 글로 나오지 않는다. 12-14부터 기록된 `update_memo` 461번 중 303번이 거절됐고, 근거로 적힌 `toolu_…` 201개는 기억에 하나도 없는 지어낸 값이었다. 근거가 있는 항목은 23개만 남았고, 모델은 끝난 일도 근거가 필요 없는 `open`으로 적었다.

- 근거는 도구 이름과 인자의 일부로 호출을 인용한다(`read_file src/app.ts`, `run_command vp test`). 인용한 단어가 모두 들어 있는 가장 최근 호출의 결과를 `cites`로 잇는다.
- 단어는 통째로 맞춘다. 같은 단어, 경로의 뒤쪽 이름(`src/app.ts`로 `/w/src/app.ts`), 이름의 앞부분(`README`로 `README.md`) 순서로 찾고, 앞 순서에서 찾으면 뒤는 보지 않는다. 글자 일부만 맞추면 `read_file tools.ts`가 `wiki-tools.ts`를 읽은 호출로 이어졌다. 도구를 말하지 않은 근거가 여러 도구의 호출에 맞으면 거절한다. 모델이 이미 이렇게 적던 근거 218개에 대 보니 164개가 풀렸다. 글자 일부로 맞추면 172개지만 그중 15개는 다른 호출을 가리켰다.
- 도구 이름만 적은 근거는 그 도구를 한 번만 불렀을 때 받는다. 여러 번이면 어느 호출인지 알 수 없다.
- 못 찾으면 최근 호출 8개를 오류에 보여 다음 한 번에 고치게 한다.
- 호출은 앞 400자에서만 찾는다. 뒤쪽은 대개 파일 내용이라 엉뚱한 편집이 걸린다.
- tool call id로 찾는 길은 없앴다. 모델에게 보이지 않는 값이라 쓸 수 없다. 요청에 id를 글로 싣는 안은 모든 도구 결과가 길어져 버렸다.
- 근거를 아예 묻지 않고 직전 호출을 자동으로 잇는 안은 버렸다. 메모와 상관없는 호출이 근거로 남아 기억 그래프를 흐린다.

## 같은 파일의 편집은 한 번에 하나씩 한다 (2026-12-24)

한 step의 도구 호출은 함께 돈다. 같은 파일을 두 번 고치면 둘 다 같은 내용을 읽고 시작했다. 12-14부터 `edit_file` 411번 중 54번이 `changed`로 거절됐는데, 모두 같은 step의 다른 편집이 성공한 경우였다. 마지막 확인과 rename 사이에는 틈도 있다. 두 편집을 400번 함께 돌려 보니 388번은 하나가 거절됐고, 12번은 둘 다 성공으로 답했지만 하나가 사라졌다.

- `write_file`, `edit_file`, `delete_file`은 파일마다 읽기부터 쓰기까지 차례로 한다. 다른 파일은 지금처럼 함께 돈다.
- sha256 확인은 그대로 둔다. 다른 프로그램이나 사용자가 고친 경우를 막는다.
- 한 step의 편집을 모두 순서대로 돌리는 안은 버렸다. 서로 다른 파일까지 기다린다.

`search_files`의 `directory`에 파일을 주면 그 파일만 찾는다. 712번 중 35번이 `not_directory`로 거절됐고, 모두 찾을 파일을 정확히 준 호출이었다.

## 카드의 명령은 글이나 읽기 git 때문에 거절하지 않는다 (2026-12-24)

2026-12-06 결정 11, 12의 두 검사는 카드가 자기 폴더 밖으로 나가는 실수와 git 상태를 바꾸는 명령을 막는다. 12-01부터 거절된 235번을 보니 대부분은 막을 이유가 없었다. 경로 거절 94번 중 69번은 경로가 아니라 `sed -n '/error TS/p'`, `/api/goals`, 주석의 `/**`였다. git 거절 141번 중 120번은 `git archive`, `git check-ignore`, `git branch --list`, `git -C … log`처럼 저장소를 바꾸지 않는 명령이었다.

- `/`로 시작하는 낱말은 첫 이름이 실제로 `/` 아래에 있을 때만 경로로 본다. 없는 폴더에는 닿을 수 없다. `/` 하나는 계속 경로다. 셸이 첫 이름을 펼치는 낱말(`/*`, `/U*/x`, `/$DIR/x`)도 경로다. heredoc 안에서는 셸이 이름을 펼치지 않으므로 `/** … */`와 `// …`는 글로 본다. 셸이 읽는 heredoc은 명령으로 본다.
- `git check-ignore`, 걸러 보는 `git branch`(`--list`, `--contains`, `--merged` 등), `git reflog -8`은 읽기다. `git branch -v 이름`은 가지를 만들므로 계속 거절한다.
- `-C <폴더>`는 경로 검사가 따로 보므로 git 검사는 건너뛰고 하위 명령을 본다. `git archive`는 출력으로만 쓸 때(`-o`, `--remote`, `--exec` 없이) 저장소를 바꾸지 않는다. 둘 다 `looksOnly`에는 넣지 않아 채팅에서는 전처럼 승인을 거친다.
- 거절은 걸린 명령을 말하고, 다른 커밋을 보는 방법을 알려 준다. `git worktree add` 13번은 모두 옛 커밋을 보려던 것이었다.
- 같은 235번을 다시 대면 52번이 남는다. `worktree add`, `stash`, `checkout`과 다른 카드의 폴더, 사용자 폴더는 모두 그대로 거절된다. heredoc을 아예 읽지 않는 안은 버렸다. Python heredoc이 사용자 폴더를 고치는 실수를 놓친다.
- 프로그램은 긴 옵션의 앞부분만 적어도 받는다(`sort --out=x`). 읽기 명령의 표는 막은 옵션의 앞부분도 막는다.
- 버전을 묻는 인자는 프로그램마다 따로 둔다. `python3 -v`는 버전이 아니라 말을 많이 하는 실행이고, `node version`은 `version`이라는 파일을 돌린다. 파이프에서 입력을 받는 자리의 버전 확인은 어느 프로그램이든 읽기로 보지 않는다. 모르는 인자를 무시하고 받은 입력을 실행하는 프로그램이 있다(`tclsh`).
- `looksOnly`는 sh처럼 읽는다. CR은 낱말의 글자라 `a\r#`은 주석이 아니다. 짧은 옵션에 붙은 경로(`-f/etc/x`)도 본다. 환경 변수를 모두 보여 주는 `set`과 jq의 `env`는 승인을 거친다. 기록된 명령 14,932개에 다시 대니 판정이 바뀐 것은 없었다.

## reranker는 후보 20개의 질문과 가까운 부분만 읽는다 (2026-12-24)

기억 검색 시간의 75%가 reranker였다. 사용자는 빠르게 하되 품질도 지키라고 했다. 검색 p50이 약 900 ms에서 약 590 ms가 되고, 순서는 전보다 나빠지지 않았다(docs/memory-search-measurements.md "rerank 속도").

- 채널별 상위 10개를 합친 후보 중 fused 점수가 높은 20개만 읽는다. 16개가 더 빨랐지만(p50 약 530 ms) 고를 때 보지 않은 질문에서 순서가 나빠졌다.
- 긴 글은 앞부분 대신 질문과 가장 가까운 부분을 읽는다. 후보를 줄여 잃는 몫을 이것이 메운다.
- 가까운 부분은 공개된 규칙으로 찾는다: Unicode 낱말, 한중일은 Lucene처럼 2글자, 나머지 낱말은 4글자 조각, 자리는 SQLite FTS5의 `snippet()`. 사용자가 첫 구현이 한글에 과적합된 것 같다고 했고, 19개 언어로 재니 맞았다(한국어 79%, 그 밖 50%). 우리 데이터에 상수를 맞춘 규칙은 공개 규칙보다 낫지 않아 버렸다. 어간 추출기는 언어를 먼저 알아야 하는데 더 낫지 않아 넣지 않았다(docs/memory-search-measurements.md "질문과 가까운 부분").
- 질문이 길어 글을 읽을 자리가 64 token보다 적으면 앞부분을 읽는다. 그보다 적은 자리에서는 가까운 부분이 앞부분보다 순서를 나쁘게 했다(두 판정 모두).
- 짧은 쌍과 긴 쌍을 나눠 돌린다. 2026-11-11에는 이득이 4%라 한 batch를 두었는데, padding이 충분히 줄 때만 나누면 14%였다.
- 판정은 기기 안에서 돈 공개 reranker 두 개가 했다. 기억 원문을 외부 모델에 보내지 않으려는 것이다. 사람이나 LLM의 판정이 아니다.

## 브리지의 로그는 stdout에 나가지 않고, 끊긴 답과 거절된 답은 이름을 갖는다 (2026-12-25)

t3code에서 context-agent 대화가 "응답하는 중에 오류가 났습니다"로 끝나는 일이 되풀이됐다. 한 대화를 따라가 보니 원인이 둘이었고, 둘 다 엔진 쪽이었다.

- **브리지의 경고가 프로토콜을 끊었다.** `context-agent acp`의 stdout은 ACP 채널이고, t3code는 JSON이 아닌 줄이 하나 오면 연결을 끝낸다. Effect의 기본 logger는 stdout에 쓰므로, 놓쳐도 되는 실패를 적는 `logFailure` 한 줄이 엔진이 일하는 중인 대화를 끊었다. 이제 두 진입점이 `stdioAcpStream` 하나를 쓰고, 이것이 연결을 만들기 전에 프로세스의 `console`을 stderr로 돌린다. t3code는 브리지의 stderr를 따로 읽어 보관한다.
- Effect logger만 바꾸는 안은 버렸다. 브리지는 `Effect.runPromise`를 여러 곳에서 부르고, 라이브러리의 `console.log`는 그래도 stdout에 나간다.
- **마지막 이벤트 없이 끝난 구독 답은 끊긴 답이다.** 연결이 읽기 오류 없이 답 중간에 닫히면 전에는 코드 없는 "Subscription provider stream failed."가 됐고 서버가 run을 잇지 않았다. 이제 `provider_interrupted`이므로 호환 모델의 답과 같이 스스로 잇는다.
- **안전 정책의 거절은 `provider_refused`다.** Anthropic은 HTTP 200으로 답하다가 `stop_reason: "refusal"`로 멈춘다. 같은 대화를 그대로 다시 보내면 또 거절되기 쉬워 run을 잇지 않고, 요청을 바꾸거나 다른 모델을 고르라고 말한다. 멈춘 답에 든 tool call은 돌리지 않는다.
- 남은 실패도 어느 것인지 이름을 문장에 싣는다. 이번에는 그것이 없어서 그 대화의 실패가 어느 쪽이었는지 기록으로 확인하지 못했다.

## 앱이 답하는 동안에는 조용한 run을 계속 다시 읽는다 (2026-12-25)

맥 스튜디오의 t3code에서 turn 둘이 또 "앱에 연결하지 못했습니다."로 끝났다(16:50:45, 17:08:39 UTC). `sleep 1000`과 `sleep 1080`이 도는 중이었고, 둘 다 마지막 이벤트에서 603초 뒤였다. 앱은 켜져 있었고 run도 계속 돌았다.

- 앱은 조용한 run의 응답 헤더를 다음 이벤트와 함께 보낸다. 그래서 본문이 300초 만에 끊긴 뒤 다시 읽기를 시작해도 Node의 fetch는 헤더를 기다리다 300초 만에 포기한다. 전날의 결정은 이것을 앱이 없는 것으로 봤고, 그래서 10분 넘게 조용한 명령은 늘 실패했다.
- 이제 다시 읽기가 연결 문제로 시작하지 못하면 앱의 버전을 물어, 앱이 답하면 다시 읽고 답하지 않을 때만 실패한다. 앱이 거절한 읽기는 전처럼 바로 실패한다.
- 앱이 헤더를 먼저 보내거나 heartbeat를 넣는 안은 고르지 않았다. 다른 이유로 끊긴 연결에서도 브리지는 앱이 꺼졌는지를 가려야 하고, 그것을 가리면 둘 다 필요 없다.

## 실행 중인 run의 thread는 개수와 관계없이 기억하고, run 로그는 delta를 합쳐 둔다 (2026-12-25)

- 계기: 사용자: Goal을 돌리면 메모리를 너무 많이 쓴다.
- 원인: `RunStore`는 최근 thread 4개의 메시지만 기억했다. run은 쓰는 동안 1초마다 thread를 저장하는데, 카드 에이전트와 그 서브에이전트가 5개 이상 함께 돌면(기록에서는 최대 11개) 서로의 기억을 밀어냈다. 그러면 저장마다 thread 전체를 DB에서 다시 읽고 디코드한다. 메모리를 아끼려던 상한이 run이 많을 때 메모리를 더 쓰게 했다.
- 결정: 실행 중인 run은 자기 thread를 붙든다(`RunStore.holdThread`). 붙든 thread는 개수와 관계없이 기억하고, 상한 4개는 아무도 붙들지 않은 thread에만 적용한다. 그 메시지는 어차피 run이 들고 있다.
- 결정: 메모리 run 로그는 한 메시지에 잇달아 붙은 delta를 이벤트 하나로 합쳐 둔다. offset의 형식과 뜻은 그대로다. 끝난 로그는 새 run이 없어도 5분마다 정리한다. 전에는 새 로그를 만들 때만 정리해서, 보드가 끝나면 마지막 로그들이 계속 남았다.
- 함께 고친 것: 모델 응답의 조각을 하나 받을 때마다 배열 전체를 복사하던 것을 `Chunk`에 붙이는 것으로 바꿨다. 자식 run은 쓴 글 전부가 아니라 마지막 메시지의 글만 든다.
- 측정(`eval/run-memory.ts`, 가짜 모델, 메시지 하나는 약 1,500자):

  | 동시 run × 메시지  |        힙 최고 |           할당량 | footprint 최고 | 이벤트 루프 지연 p95 |
  | ------------------ | -------------: | ---------------: | -------------: | -------------------: |
  | 4 × 900, 전 → 후   |     93 → 96 MB |     257 → 269 MB |   245 → 246 MB |             3 → 2 ms |
  | 8 × 900, 전 → 후   |   196 → 109 MB |   1,601 → 441 MB |   374 → 285 MB |             7 → 4 ms |
  | 8 × 4,000, 전 → 후 | 1,098 → 261 MB | 7,181 → 1,175 MB | 1,384 → 520 MB |           44 → 14 ms |
  - run 로그는 delta 하나에 404 → 64바이트(하나씩 붙일 때), 187 → 43바이트(다섯씩 붙일 때)다.
  - 조각 10,000개짜리 응답 하나를 모으는 데 드는 할당은 1,236 → 21 MB다.

- 버린 안: 카드의 무거운 명령(테스트, 타입 검사, 빌드) 동시 실행 상한. 기록에서 무거운 명령이 셋 이상 겹친 시간은 4%뿐이라, 얻는 것보다 카드가 기다리는 비용이 크다.
- 남은 것: 트랜스포머(임베딩·reranker) 프로세스 분리와 유휴 해제는 Goal·색인 큐 인지형 유휴 해제 및 로컬 파일 경로 전달 방식으로 별도 검토한다.

## Goal 실행 중에는 백그라운드 벡터·스킬 임베딩을 멈추고, 보드 자식의 중간 `assistant` 노드는 벡터에서 뺀다 (2026-12-26)

- 계기: 사용자: Goal 실행 중 임베딩 모델이 반복 실행되어 RAM·CPU를 과도하게 사용한다.
- 원인: 보드 자식(카드 에이전트, 검증자, 충돌 해결자)의 모든 step `assistant` 노드가 일반 대화와 같이 `nodes`에 기록되어 벡터 임베딩 대상에 들어갔고, 계획자 자동 run 뒤(`indexAfterRun`)·임포터 주기 실행(`settleWritten`)·카드 시작마다 도는 `SkillSearch.prepare`/`find_skill`이 Goal 빌드·테스트와 동시에 ONNX 모델을 계속 돌렸다.
- 수정(2026-12-28): 신호를 "보드가 켜져 있음"에서 "보드가 띄운 run이 지금 돌고 있음"으로 바꿨다(`BoardActivity.hasActiveRun`, `memory/board-activity.ts`). 보드는 사용자의 판단을 기다리며 며칠씩 켜져 있을 수 있고, 그동안 모든 대화의 색인과 해석이 멈춘 채 이어지지 않았다. 이제 도는 run이 없어지면 미룬 일을 30초 안에 스스로 이어 간다(`BoardActivity.afterRuns`).
- 결정: 보드 자식(`kanban:*`)이 기록하는 `assistant` 노드에 `detail.boardRun: true`를 남기고 `embeddedKindFilter`·`nodes_embeddable` 인덱스에서 제외한다(기존 DB는 마이그레이션으로 표식 보정). 노드 자체와 lexical 색인은 그대로 유지해 근거 조회·단어 검색에는 남는다.
- 결정: 활성 Goal 보드(`kanban_goals.status = 'active'`, `phase = 'running'`, `plan.status = 'executing'`, `goal.status != 'paused'`)가 도는 동안에는 `indexAfterRun`·`Importer` `settleWritten`·`SkillSearch`의 벡터 임베딩(및 후속 해석)을 멈추고 모델 없는 lexical 색인·BM25 단어 검색만 수행한다. Goal이 일시정지되거나 끝나면 다시 벡터 색인이 이어진다.

## 끝난 명령은 분리된 자식이 파이프를 잡고 있어도 기다리지 않는다 (2026-12-26)

`runCommand`는 정상 종료(`exitStatus`) 뒤에도 stdout/stderr pipe가 모두 닫힐 때까지 끝없이 기다렸다. 빌드 서버처럼 분리된 자손 프로세스가 상속한 pipe를 붙잡고 있으면, 이미 0으로 끝난 명령도 `timed_out`으로 바뀐다.

- 정상 종료 뒤에도 pipe를 끝없이 기다리지 않고 종료 코드로 판정한다. 명령의 프로세스 그룹이 비었는데도 pipe가 열려 있으면 분리된 자손이 잡은 것이므로 100ms(`closeGraceMs`) 뒤 그만 기다린다.
- 수정(2026-12-28): 처음에는 그룹을 보지 않고 100ms만 기다렸다. 그러면 `build & echo started`처럼 `wait` 없이 띄운 작업이나 `> >(tee log)`가 셸보다 늦게 끝날 때 그 작업을 죽이고 출력 없이 `succeeded`로 답했다. 릴리즈 전에 고쳤다. Windows는 그룹을 볼 수 없어 전처럼 pipe가 닫힐 때까지 기다린다.

## 카드 검증과 재시도는 Goal 브랜치와 먼저 맞춘다 (2026-12-26)

12-07 이후 기록을 다시 보니, `verifyAndIntegrate`가 `verifier.verify`를 끝까지 돌린 뒤에야 `squashIntoGoal`에서 `GoalAdvanced`를 발견해 `syncWithGoal` 뒤 처음부터 다시 검증했다. 이 때문에 중복 검증 49회(2.69시간, 카드 검증 14.1시간의 19%)가 버려졌고, 그중 27회(1.45시간)는 검증이 시작되기 전에 이미 다른 카드가 통합돼 있었다. `behavioral-spec-runner`(`cb49c717`)의 5회 연속 반려도 원인이 같았다. 원인 커밋(`2089a49f`)의 타입 오류를 고친 형제 카드(`decision-matchers`, `c9c4dba9`)는 첫 반려보다 40초 앞서 Goal 브랜치에 들어갔지만, 재시도와 검증 모두 통과 전에는 `syncWithGoal`을 부르지 않아 4·5번째까지 낡은 트리에서 반려됐다.

- 수정(2026-12-28): `cleanAfterVerify`는 새 시도가 lease한 worktree를 건드리지 않는다. 검증 중에 사용자가 카드를 다시 열면, 늦게 끝난 옛 검증의 정리가 새 시도의 커밋 안 된 작업을 지웠다. 병합 뒤의 `installDependencies`는 카드 잠금만 쥐고 돈다. Goal 잠금까지 쥐면 설치하는 몇 분 동안 다른 카드가 통합하지 못한다.
- `verifyAndIntegrate`는 `verifier.verify` 전에 `syncWithGoal`을 먼저 실행한다. 충돌은 검증을 돌리기 전에 바로 `resolveConflict`로 보내고, 검증 도중에 Goal 브랜치가 움직여 `squashIntoGoal`이 `GoalAdvanced`를 돌려줄 때만 다음 라운드에서 다시 맞추고 검증한다.
- 이어 가는 카드 시도(`deliver`)는 `workspace.lease` 직후 `catchUpWithGoal`로 깨끗하고 병합 중이 아닌 worktree에 Goal 브랜치를 먼저 합친다. 충돌하면 병합을 취소해 worktree를 그대로 두고, 충돌 처리 경로는 `verifyAndIntegrate`의 `resolveConflict` 하나로 둔다.
- 병합 부작용 보완: `syncWithGoal`/`catchUpWithGoal` 병합 전후 커밋 사이에 의존성 매니페스트·lockfile(`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `package-lock.json`)이 바뀌면 `installDependencies`를 다시 실행한다.
- 오염 worktree 부작용 보완: 검증 직후 격리된 카드 worktree에서 `cleanAfterVerify`(`git checkout -- . && git clean -fd`, ignored 캐시 유지)를 실행해 검증기가 남긴 미추적·수정 파일 때문에 다음 라운드 `syncWithGoal`이 `WorktreeDirty`로 실패하거나 `catchUpWithGoal`이 건너뛰지 않게 한다.

## `knip`과 Effect `Schema`·`Rpc` 프리프로세서를 `ready` 검사에 더한다 (2026-12-26)

- 대규모 용어·심볼 리네임 전에 미사용 파일·의존성·내부 export를 자동으로 잡기 위해 `knip@6.56.2`(캐시 패치 포함)와 TS 6 컴파일러 API용 `typescript-legacy@6.0.3`을 도입하고 `vp run knip:check`를 `ready` 게이트에 연결했다.
- `tools/knip/schemas.ts`는 `~effect/Schema/Schema`와 `~effect/rpc/Rpc` 브랜드가 붙은 계약을 미사용 export 보고에서 제외하고, `tools/knip/check.ts`는 파일 목록·매니페스트·tsconfig·lockfile 지문으로 `node_modules/.cache/knip-check` 캐시를 무효화한다. 두 스크립트 모두 억제 주석 없이 저장소의 `ratchet`·`effecttsgo`·`anti-slop` 규칙을 통과한다.
- `apps/agent/app/components/ui/*.tsx`와 `*.browser.tsx`는 디자인 시스템 프리미티브 및 Chromium 테스트 자산으로 유지한다. `packages/*`는 `package.json` `exports`(및 `requireRuntime`으로 읽는 `native-io`·`turbovec`)를 공개 경계로 존중해 `includeEntryExports`를 끄고, `src/db/migrations.ts`의 개별 마이그레이션 상수 export와 `src/providers/image-contracts.ts`의 공개 별칭 중복만 `ignoreIssues`로 남겼다.

## 표준 도메인 어휘를 정하고 한국어 문구는 `lint/wording`으로 강제한다 (2026-12-26)

- `context-generactive-t3code`와 용어를 1:1로 맞추기 위해 [docs/vocabulary.md](vocabulary.md)에 표준 어휘를 확정했다: 실행 단위 `Run`/`Statement`(`Turn`은 외부 프로토콜 경계에만 허용), `Vocabulary`(구 `Glossary`/`ProjectTerms`/`단어사전`/`용어집`), `DomainQuestion`(구 `StakeholderQuestion`/`이해관계자 질문`), `DeveloperDecision`(구 `HumanDecision`/`사람의 판단`, 짧은 라벨 `판단` 허용), `WikiProposal`(구 `DistilledOverlay`/`증류 오버레이`), 그리고 모호한 `settle*`/`Settlement` 대신 6개 영역별 구체 동사(`cleanup*`, `resolve*`, `advanceQueue`/`completeRequest`, `finishLogin`, `mergeCompleted`).
- 1차 전환으로 `lint/wording/policy.ts`의 `preferredSpellings`(당시 이름 `glossary`)에 금지 표현을 등록해 한국어 문구를 즉시 강제하고, 기존 Lingui 메시지(`board-command.ts`, `tool-view.ts`)와 브리핑 헤더(`questions/briefing.ts`)를 맞췄다. 내부 심볼 리네임(2차)과 HTTP/MCP/도구명 wire 전환(3차)은 별도 단계로 진행한다.

## 표준 어휘 2·3차 전환을 마치고 `0.11.4` SQLite 하위호환은 경계에서 유지한다 (2026-12-27)

- `StakeholderQuestion` → `DomainQuestion`(`answer_domain_question`), `Glossary`·`ProjectTerms` → `Vocabulary`(`read_vocabulary`, `save_vocabulary`, `/api/projects/vocabulary`, `/api/projects/:project/vocabulary`, `vocabulary_term`), 내부 `Turn` → `Statement`·`WriteSlots`, `HumanDecision` → `DeveloperDecision`(`developer_decision`, `developerDecision`, `vocabularyChanges`), 모호한 `settle*` 6개 영역을 구체 동사로 모두 전환했다.
- `0.11.4` 및 `0.0.17` DB를 테이블 재구축 마이그레이션 없이 그대로 열 수 있도록 물리 SQLite 테이블·컬럼·workflow 이름(`project_terms`, `wiki_base_glossary`, `kind = 'glossary_term'`, `next_turn`, `settled_at`, `human_decision_facts`, `human_decision_closures`, `"HumanDecisionExecution"`)은 유지하고, 읽기/쓰기 경계(`storedEntryKind`, `PersistedPlanStep`/`cardStatuses`, `requestJson`의 `PreReleaseReview.glossaryChanges` → `vocabularyChanges`, `acp/tool-view.ts`의 `save_project_terms` 표시 별칭)에서 표준 이름으로 변환한다.

## 표준 어휘는 이번 변경과 닿지 않은 파일에도 예외 없이 적용한다 (2026-12-28)

- 계기: 2·3차 전환은 칸반·위키·대기열처럼 그때 고치던 영역만 바꾸고, 코드 실행·하위 에이전트·OAuth·색인·평가 도구·테스트·README의 옛 이름을 "이번 범위 밖"으로 남겼다. 사용자가 의미를 맞추는 일에 파일별 예외를 두지 않기로 정했다. 같은 뜻에 이름이 둘이면 다음 코드가 어느 쪽을 따를지 알 수 없기 때문이다.
- 코드의 남은 `settle*`과 내부 `turn`을 모두 바꿨다. 새 이름은 [vocabulary.md](vocabulary.md)의 두 표에 있다. `Glossary`를 린트의 "권장 표기 목록" 뜻으로 쓰던 이름도 `preferredSpellings`로 바꿔 `Vocabulary`와 섞이지 않게 했다. 판정이 없는 검사는 `unchecked`와 `unjudged` 두 이름이던 것을 `unjudgedCards`·`unjudgedOutcomes`로 합쳤다. `eval/search-set/turns.ts`는 `user-statements.ts`가 됐고, 그 명령도 `user-statements`다.
- 바깥에서 보이는 이름도 바뀐다: 채팅 API의 거절 사유 `no_user_turn` → `no_user_statement`, 메시지 전달 방식 `next_turn` → `next_run`, 엔진 MCP `read_goal_board`의 `uncheckedOutcomes` → `unjudgedOutcomes`. `context-generactive-t3code`는 옛 이름을 어느 것도 읽지 않아 따로 맞출 것이 없었다. 저장된 값은 그대로 읽는다: 대기열은 `next_turn`으로, `/compact` 기록은 `summarizedTurns`로 계속 저장하고 읽을 때 새 이름으로 바꾼다.
- 남긴 것은 우리가 고를 수 없는 이름뿐이다: `0.11.4`가 이미 저장한 DB·workflow 이름과 적용된 마이그레이션의 본문, `0.11.4` wire fallback, 외부 프로토콜과 라이브러리의 이름(ACP `PromptTurn`·`end_turn`·`forksFromTurn`, provider API, `Promise.allSettled`), 금지 표현 목록 자체, 날짜가 붙은 과거 기록.

## Goal 수준 체크아웃은 Goal이 끝날 때까지 재사용한다 (2026-12-26)

최근 6개 Goal에서 `checkOutcomes`가 `{ concurrency: 1 }`로 돌며 Outcome 하나마다 `.goal` worktree를 새로 만들고 `pnpm install`을 돌린 뒤 삭제해, Outcome 70회·Goal 13회(총 83회)의 설치·삭제가 반복됐고 마지막 카드 통합 후 꼬리 시간만 2.48시간에 달했다.

- 수정(2026-12-28): 릴리즈 전 검토에서 재사용이 드러낸 두 문제를 고쳤다. (1) 설치가 한 번 실패하면 `node_modules`가 일부 남아 다음 검사가 설치를 건너뛰었다. 이제 설치에 성공한 commit을 그 checkout의 git 폴더(`kanban-installed-commit`)에 적고, 적힌 commit이 없거나 그 뒤로 매니페스트·lockfile이 바뀌었으면 다시 설치한다. (2) 병렬 검증자가 checkout 하나를 함께 쓰므로, 하나가 파일을 고치면 옆의 판정까지 `ChangedWork`가 됐다. 이제 그런 outcome만 새로 정리한 checkout에서 하나씩 한 번 더 판정한다. 남은 한계: 옆 검증자가 고친 파일 때문에 `Rejected`로 판정한 outcome은 구별할 수 없어 다시 돌리지 않는다.
- `goalCheckoutAt`은 `.goal` worktree가 이미 등록되어 있고 폴더도 남아 있으면 삭제하지 않고 재사용한다. acquire 시점에 진행 중 merge를 취소하고 `head`로 강제 checkout·reset·clean(`-fd`)한 뒤, `node_modules`가 없거나 의존성 매니페스트·lockfile이 바뀌었을 때만 `installDependencies`를 다시 돌린다.
- scope가 닫힐 때는 폴더를 버리지 않고 미추적·수정 파일과 진행 중 merge만 정리한다. 개별 읽기 전용 `OutcomeVerifier`는 정리하지 않고, `checkOutcomes` 한 묶음이 하나의 `goalCheckout` scope를 공유해 최대 4개(`outcomeCheckConcurrency`)까지 병렬 실행한다(`sequential` 모드는 프로젝트 자체라 계속 1개씩).
- Goal이 완료될 때 오케스트레이터가 `removeGoalFolder`로 `.goal`을 치우고, janitor도 `plan.status === "completed"`이며 대기 시도가 없는 Goal 폴더를 orphan으로 정리한다.

## 선행 카드가 검증에 들어가면 후속 카드를 먼저 시작한다 (2026-12-26)

최근 6개 Goal에서 보드 활성 시간의 41.8%(6.34시간)가 코딩 0장인 `ONLY_card_verify` 상태였다. 의존 간선마다 선행 카드의 코딩(중앙값 1.53분) 뒤에 검증(2.62분)까지 모두 끝나 `done`이 되어야 후속 카드가 시작했기 때문이다.

- 수정(2026-12-28): 릴리즈 전 검토에서 고쳤다. 아래 세 번째 항목의 `commit-tree` + `cherry-pick`은 더 쓰지 않는다.
  - 이식은 worktree를 Goal HEAD로 되돌린 뒤 변경을 다시 얹었기 때문에, 그 사이에 앱이 멈추면 카드 작업이 HEAD에서 사라졌다. 이제 Goal 브랜치를 기준 commit 위에 놓은 merge commit을 만들어 카드에 merge한다. git이 기준 commit을 공통 조상으로 보아 카드 자신의 변경만 남고, HEAD는 줄곧 카드 작업을 담는다.
  - 카드 큐는 worktree를 lease한 뒤 보드를 다시 읽는다. 설치에 몇 분이 걸리는 동안 선행 카드가 끝나거나 되돌아갈 수 있기 때문이다. 선행 작업을 놓을 수 없으면 에이전트를 돌리지 않고 `DependenciesUnmet`으로 끝내며, 그 카드는 선행 카드가 모두 `done`이 될 때까지 다시 먼저 시작하지 않는다. 전에는 같은 충돌로 쉬지 않고 다시 시작했다.
  - `verify`에서 선행 카드를 기다리는 카드(`waitsInVerify`)는 파일 겹침으로 다른 카드를 막지 않는다. 전에는 되돌아간 선행 카드가 자기를 기다리는 카드에 막혀 보드가 멈췄다.
- worktree 모드에서는 모든 이행적 선행 카드가 `done` 또는 `verify`에 있으면 `backlog` 카드를 먼저 `in_progress`로 시작한다(`dependenciesCommitted`). `assignable`의 경계 겹침 검사에서 이 카드가 위에 쌓는 `verify` 선행 카드는 막지 않는다.
- `deliver`는 `seedVerifyDependencies`로 `verify` 선행 브랜치를 위상 순서대로 합치고 기준 트리를 `refs/kanban/base/<goal>/<card>`에 기록한다. 선행 브랜치가 없거나 충돌하면 기준 ref 없이 실패 사다리 증가 없이 `backlog`로 되돌린다.
- 이후 `syncWithGoal`/`catchUpWithGoal`은 기준 ref가 있으면 전체 머지 대신 기준 커밋 대비 이 카드 자신의 변경(`commit-tree` + `cherry-pick --no-commit`)만 최신 Goal HEAD 위로 이식한다. 그래서 선행 카드가 검증에서 반려되어 고친 뒤 통합되어도 버려진 파일이 살아나지 않는다. 시드·이식·롤백 모두 의존성 매니페스트·lockfile이 바뀌면 `installDependencies`를 다시 돌린다.
- 후속 카드의 검증과 통합은 모든 이행적 선행 카드가 `done`이 된 뒤에만 시작한다(`dependenciesDone`). `sequential` 모드는 기존처럼 `done`까지 기다린다.

## 판정 없이 끝난 카드 검증은 재코딩하지 않고 `verify`에 보류한다 (2026-12-27)

5시간 구독 한도 `429` 구간 기록에서 이미 코딩을 마치고 `verify`에 들어간 카드들이 `CardVerifier`에서 `VerdictFailure.NotFinished`(`provider_rate_limited`)로 끝났는데, `OutcomeVerifier`·`GoalVerifier`와 달리 `orchestrator.ts`의 `verifyIn`이 이를 `failCard`로 처리했다. 그래서 끝난 카드가 `ready`(`generation + 1`, `failureStreak + 1`)로 밀려나 처음부터 다시 코딩하다 `blocked`(`ReplanRequested`)까지 번졌다.

- `endedWithoutVerdict`(`NoVerdict`, `NotFinished`, `ModelSelectionRequired`, `Unavailable`)는 실패 사다리를 올리지 않고 카드를 `verify`에 그대로 보류한다(`unjudgedCards`). `Rejected`와 `ChangedWork`만 기존처럼 `failCard`로 보낸다.
- 보류된 카드는 `checks_unjudged`로 계획자에게 알리고, `KanbanBoardView.unjudgedCards`·`RunningBoard.unjudgedCards`·`/board`·MCP(`read_goal_board`, `wait_goal_board`)에 드러낸다. `recheck`는 사람만 풀 수 있는 실패(`verdictNeedsUser`)를 제외하고, 사용자의 요청(`KanbanCommand.RerunUnjudgedChecks`, `0.11.4` 호환용 `RecheckOutcomes` 별칭 유지)는 모든 보류 카드·결과·Goal 검증을 다시 실행한다.
- `unjudgedCards` 기록은 검증 fiber 종료 전에 끝나고 `run-state` 발행과 `pokes`는 `Fiber.await` 뒤로 미뤄, 종료 직후 `recheck`가 `FiberMap`에 걸려 버려지거나 다음 look이 즉시 중복 검증을 시작하지 않게 한다.

## 카드 검증 프롬프트에 Goal 브랜치 대비 변경 파일과 diff를 넣는다 (2026-12-27)

`CardVerifier`가 카드 에이전트보다 많은 step을 쓰며 초반에 `git status`·`git log`·`git diff`로 변경 범위를 다시 찾았다. 프로젝트별 도구(`ratchet` 등)는 대상 저장소마다 있거나 없을 수 있으므로 엔진에 하드코딩하지 않는다.

- 수정(2026-12-28): 파일 이름은 `-z`로 읽는다. `-z`가 없으면 git이 한글 이름을 따옴표와 숫자로 바꿔 `boundaries` 검사와 어휘 검사가 그 파일을 놓쳤다. 비교 기준은 카드가 이미 가진 Goal commit(`--merge-base`)이고, 목록마다 이름은 200개까지만 적는다. Goal 브랜치에 이미 들어간 카드를 다시 검증할 때(`onGoalBranch`)는 차이가 없어 "바뀐 파일 없음"으로 읽히므로 싣지 않는다.
- `card-changes.ts`는 범용 `git` 명령과 카드 계약(`boundaries`)만 사용해 `refs/heads/ctx/goal/<goalInstanceId>` 대비 변경 파일 목록(`--name-status`), `boundaries` 밖 변경 파일, 주요 lockfile 본문을 뺀 크기 제한(24,000자) unified diff를 `CardVerifier` 메시지에 넣는다.
- Goal 브랜치가 없는 순차 모드나 비-git 폴더에서는 빈 문자열로 생략하고, 실패해도 로그만 남기고 검증은 그대로 진행한다.
- `forbiddenExports`가 먼저 통과한 경우에만 계산해 금지 동의어 조기 거절에는 불필요한 `git diff`를 돌리지 않는다.

## 끊긴 명령은 "결과 모름"으로 알리고, 쓰이지 않던 백그라운드 작업을 지운다 (2026-12-28)

백그라운드 작업을 띄우던 연결은 2026-12-13에 스킬 도구들과 함께 사라졌는데, 끊긴 호출 확인은 계속 `background_tasks`의 행을 찾았다. 행은 언제나 없으므로, 일부가 돌았을 수 있는 채팅의 `run_command`를 "시작하지 않았고 바뀐 것이 없다"고 모델에게 알렸다.

- 끝을 남기지 못한 `run_command`는 `NotChecked`("결과 모름, 다시 부르기 전에 상태를 확인하라")다. 2026-12-04 계획 057의 `background_tasks` 확인을 대신한다.
- 시작하는 곳이 없는 `BackgroundTasks`, 도구 `get_background_result`·`cancel_background_task`, `SessionRunState.background`를 지운다.
- 표 `background_tasks`와 알림 payload `BackgroundEnd`의 Schema는 남긴다. 옛 DB에 그 행이 있다.

## 쓰지 않는 화면 컴포넌트를 지운다 (2026-12-28)

2026-12-13에 옛 채팅 화면을 없앤 뒤(`c7d143d5e`) `apps/agent`에는 보고서와 엔진 상태 페이지만 남았는데, 채팅 화면이 쓰던 UI 컴포넌트와 provider, 의존성은 그대로 있었다.

- `components/ui`는 두 페이지가 쓰는 `badge`와 `collapsible`만 남긴다. `root.tsx`의 provider 네 개와 쓰는 곳이 없는 의존성 여섯 개를 뺀다.
- `app.css`에는 두 페이지가 쓰는 토큰만 둔다. 쓰이는 class 127개의 규칙이 지우기 전 빌드와 같은지 확인했다.

## 끝난 계획과 조사 문서를 지운다 (2026-12-28)

에이전트가 끝난 계획, 한 번 쓰고 만 조사, 지운 기능(`run_skill`, `save_code_skill`, `delegate_to_agent`)을 설명하는 README를 지금 사실로 읽었다. 사용자는 문서를 줄이고 지금과 맞지 않는 것을 없애기로 했다.

- `plans/` 전부, 루트의 일회성 보고서, `docs/designs/`, 끝난 조사와 원시 측정 JSON, 링크만 모아 둔 README를 지운다. 지금 코드의 계약이나 운영 방법을 적은 문서만 남긴다.
- 새 계획과 조사 문서는 일이 끝나면 지우고, 남길 결정만 이 파일에 옮긴다.
- 지운 문서에서 아직 구현하지 않은 합의를 옮겨 적는다(2026-11-21 규칙 R6·R7). 배경은 `git show 4ffb3c249:plans/consistency-rules.md`에 있다.
  - R6: 격리·브랜치·검증·통합의 단위는 프로젝트가 아니라 저장소다. 카드 하나는 저장소 하나에만 쓰고, 쓰는 저장소를 프로젝트 폴더 기준 경로로 적는다(비우면 프로젝트 폴더 자신). Goal은 손댄 저장소마다 Goal 브랜치를 하나씩 갖는다. 카드의 작업 폴더는 프로젝트와 같은 배치다. 맞물린 변경은 저장소마다 카드를 두고 의존 관계로 잇는다. Goal 전체 검증은 Goal 브랜치들을 한 폴더에 모아 놓고 한다. 버린 안: 카드 하나가 저장소 여러 개에 쓰기. 반쯤 통합된 카드를 다루는 규칙이 따로 필요해진다.
  - R7: 여러 저장소에 걸친 Goal은 모든 저장소가 준비된 뒤에 끝낸다. 저장소마다 사용자 브랜치를 Goal 브랜치에 합치고, 모은 폴더에서 검증한 뒤, 사용자 브랜치를 차례로 옮긴다. 그 사이 움직인 저장소만 다시 한다. PR도 모두 준비된 뒤 함께 열고 서로를 적는다. 버린 안: 준비되는 대로 옮기기. 한 저장소만 먼저 들어간 상태가 생긴다.
  - 기본값(사용자가 바꿀 수 있다): 앱은 저장소를 미리 찾지 않고, 카드가 적은 경로가 프로젝트 폴더 안의 git 최상위인지만 확인한다. 의존성은 카드가 쓰는 저장소에만 설치한다.
  - 그래서 지금은 바깥 git 저장소가 안쪽 clone들을 ignore하는 workspace 프로젝트의 안쪽 저장소를 카드가 고칠 수 없다.
- 지운 문서가 남은 일로 적었던 것이다. 현재 코드로 다시 확인하지 않았으므로 고치기 전에 재현부터 한다.
  - 카드 검증자와 병합 에이전트의 끊긴 호출은 run마다 thread가 달라 다음 run에 알려지지 않는다.
  - 백그라운드 단계를 저장하고 interrupt를 만들기 전에 프로세스가 죽으면 승인을 묻지 않은 채로 남는다.
  - 재시작으로 마지막 run이 끊긴 부모는, 이어서 돈 자식이 끝나도 깨어나지 않는다.
  - `stopTask`는 같은 taskId의 가장 오래된 항목만 멈춘다.
  - 대화를 멈춰도 검증자와 충돌 해결 에이전트는 계속 돈다.
  - checkpoint CLI는 비정상 종료 뒤 앱을 다시 켤 때까지 `chat_runs.status = running`을 실행 중으로 본다.

## 부르는 곳이 없는 API와 서비스 메서드를 지운다 (2026-12-28)

옛 채팅 화면(2026-12-13에 삭제)만 부르던 endpoint와, 그 endpoint만 쓰던 서비스 메서드가 테스트와 함께 남아 있었다. t3code fork와 ACP bridge가 부르는 경로를 0.11.4와 앱 v0.11.0까지 확인했고, 아래 것은 어느 쪽도 부르지 않는다.

- 폴더 선택 창, 프로젝트의 판단 대기 함과 승인 대기 목록, 대화의 기다리는 알림, 답 없는 질문 버리기, 돌고 있는 대화 목록, 모든 프로젝트의 이벤트 스트림 endpoint를 지운다.
- Work Trace를 읽는 API와 끄는 설정 `workTraceEnabled`를 지운다. 기록은 계속한다. 재시작 뒤 이어 하기, 부모 알림, 대화 보관과 삭제가 그 기록을 읽는다.
- 읽는 곳이 없던 산출물 기록(`work_artifacts`)은 더 쓰지 않는다. 표와 이미 있는 행은 남고, 대화를 지우면 함께 지운다.
- task 하나만 보관하거나 복원하는 저장소 경로는 남긴다. 시작할 때 끝나지 않은 작업을 저장된 intent대로 이어 하기 때문이다.

## 이미지 생성은 서비스 하나로 하고, 쓰이지 않던 provider 도구를 지운다 (2026-12-28)

이미지를 만드는 길은 OpenAI Images API 하나인데, 길을 고르는 카탈로그와 점수 계산, 모델별 기능 플래그, provider 네이티브 도구 18개의 표와 정책이 그 앞에 있었다. provider 도구는 켜진 적이 없는 이미지 경로만 조립했고, 그 경로를 고르는 `forwardedProps.imageIntent`를 보내는 클라이언트도 없었다. 2026-11-16의 `ImageMediaWorkflow`와 그 앞의 route catalog, provider 도구 결정을 대신한다.

- `ImageGeneration` 하나가 허락과 설정을 확인하고, 만들고, 저장한다. `ImageGenerationSettings`가 켜짐과 Claude 대화의 동의를 읽고 바꾼다. 다른 모델이나 경로가 실제로 생기면 그때 고르는 단계를 둔다.
- 서버와 ACP 브리지가 `GeneratedImage` Schema 하나를 함께 쓴다. 전에는 서버가 `executorMediaModel`을 객체로 답하고 브리지는 글로 읽어서, 0.6.0부터 `/image`가 돈을 쓴 뒤 늘 실패로 끝났다.
- 거절은 사용자가 바꿀 수 있는 까닭을 말한다. 동의하지 않은 Claude 대화는 API 키가 아니라 동의가 없다고 답한다. 이미지를 만들기 전에 다른 provider의 로그인과 모델 목록을 읽지 않는다.
- 저장된 설정 `modelFeatureFlags`는 읽지 않고, 설정을 다시 쓸 때 사라진다. `crossProviderMediaConsent`의 모양과 키는 앱도 읽으므로 그대로다.

## `notify_session`과 그 전달 경로를 지운다 (2026-12-28)

다른 대화에 메시지를 남기는 도구 `notify_session`은 2026-12-13(0.5.1)에 모든 run에서 빠졌는데, 저장, 전달, 고리 검사와 모델이 읽는 글은 그대로였다. `run_code`의 설명과 권한 검토 prompt가 부를 수 없는 도구를 계속 말했다. 2026-11-13의 영속 저장과 다음 run 전달, 2026-11-28의 깨우기와 고리 결정을 대신한다.

- `orchestrator_notifications`에 행을 넣는 곳은 Work Trace task의 상태 변화와 보드의 호출 둘이다. 0.5.0까지 남은 `conversation` 행은 읽지 않고 대화를 깨우지도 않는다. 표와 열은 그대로다.
- 옛 대화의 도구 기록을 읽는 제목(`acp/tool-view.ts`)과 도구의 effect(`retiredToolEffects`)는 남긴다.

## 패키지 진입점은 앱이 쓰는 것만 내보낸다 (2026-12-28)

`memory-agent`의 `index.ts`는 이름 538개를 다시 내보냈고 앱은 그중 100개쯤만 썼다. knip은 진입점의 export를 쓰인 것으로 세므로, 2026-12-13에 화면과 함께 없어졌어야 할 채팅 클라이언트(`api/chat-session.ts`, `api/chat-view.ts`)를 비롯해 진입점 뒤의 죽은 코드가 보이지 않았다.

- `index.ts`와 `package.json`의 `exports`에는 `apps/agent`가 가져다 쓰는 것만 둔다. 패키지 안의 코드와 테스트는 정의한 파일에서 바로 가져온다. `vp run knip:check`가 진입점의 export도 검사한다(`includeEntryExports`).
- 테스트만 쓰는 함수는 `src/testing`이나 `tests/support`에 둔다.
- 서명한 릴리스 manifest와 updater 계약(`apps/agent/server/release-contract.ts`)을 지운다. 연결한 적이 없고, 앱은 고정한 엔진 버전을 내려받아 checksum으로 확인한다.

## 외부 에이전트 대화 기능을 지운다 (2026-12-29)

Context Agent 앱이 Codex 같은 외부 에이전트를 직접 실행한다. 엔진에서 같은 일을 하던 ACP 클라이언트와 신뢰 설정, 기억 전달을 지운다.
기존 대화는 일반 대화로 열고, 사용자가 다시 말을 걸면 앱의 모델이 이어 간다. 업데이트할 때 남아 있던 실행과 승인 대기, 다시 시도 대기는 한 번 끝낸다(`externalAgentsDropMigration`). 그러지 않으면 재시작이 사용자 모르게 다른 모델로 이어 간다.
0.11.4 엔진의 외부 에이전트가 물은 승인은 브리지가 한 번짜리로 묻는다. 묻지 않으면 그 엔진이 하루까지 기다린다.
엔진 0.11.4 클라이언트가 필수로 읽는 기억 설정 응답의 `externalAgentMemory`는 항상 `false`로 보낸다.
