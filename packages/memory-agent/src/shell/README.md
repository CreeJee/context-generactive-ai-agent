# shell

## Overview

`packages/memory-agent/src/shell`은 sh 스킬 스크립트와 `run_command`의 스크립트를 호스트 명령으로 실행하는 계층이다. `run.ts`는 명령 하나를 자식 프로세스(POSIX에서는 별도 프로세스 그룹)로 띄운다. 이 파일은 타임아웃·취소·강제 종료, 출력 head/tail 캡처, 비밀 환경 변수 제거를 맡는다. `read-only.ts`는 스크립트를 실행하기 전에 글로 읽어, 읽기만 하는지, 인자를 명령으로 실행하는지, 어떤 경로를 적는지, git 상태를 바꾸는지 판정한다. 스크립트는 OS 샌드박스 없이 사용자 권한으로 돈다(decisions.md "호스트 명령은 샌드박스 없이 돌리고 스캔으로 가른다 (2026-12-06)").

## Interface

- `runCommand` — `CommandOptions`(`command`, `cwd`, `timeoutSeconds`, `env`, 선택 `onOutput`)로 호스트에서 명령 하나를 실행하고 `CommandResult`를 돌려주는 Effect. `ChildProcessSpawner`가 필요하고, 실패하면 `CommandStartFailed`를 낸다
- `CommandResult` — 실행 결과 타입: `status`(`succeeded`|`failed`|`timed_out`|`cancelled`), `exitCode`, `signal`, `durationMs`, `stdout`/`stderr`, `*Truncated` 플래그
- `CommandOptions` — `runCommand` 입력 타입. `onOutput`은 명령이 도는 동안 지금까지의 출력을 받는다. 첫 1분은 0.25초마다, 그 뒤에는 1초마다, 바뀌었을 때만, 끝난 줄(`\n`이나 `\r`)까지만 준다. 반만 찍힌 비밀은 가릴 수 없기 때문이다
- `outputText({ stdout, stderr })` — 두 stream을 사람이 읽는 글 하나로 잇는다
- `CommandStartFailed` — 프로세스 spawn 실패를 나타내는 `Schema.TaggedError`(`reason: SpawnFailed`, `cause: Defect`)
- `stopAllCommands(force?)` — 이 프로세스가 소유한 모든 셸 명령을 취소한다. `force`면 `SIGKILL`로 즉시 죽인다. 서버 종료 때 쓴다
- `commandEnvironment(source)` — 비밀로 보이는 환경 변수와 에이전트 자신의 trace 내보내기 설정(`OTEL_*`)을 빼고 `TERM=dumb`, `NO_COLOR`, `PAGER=cat`, `GIT_PAGER=cat`, `GIT_TERMINAL_PROMPT=0`을 넣은 env를 만든다
- `hostShell(source)` — 명령이 실행될 셸 파일 경로(로그인 셸, `/bin/sh` 또는 `cmd.exe`)를 돌려주는 Effect
- `defaultTimeoutSeconds` / `maxTimeoutSeconds` — 명령 타임아웃 기본값 120초, 최대값 1800초
- `scriptLines(script)` / `scriptSteps(script)` — sh 스크립트를 실행하지 않고 글로 읽는 순수 함수(`script-text.ts`). `scriptLines`는 빈 줄과 주석을 뺀 줄을, `scriptSteps`는 `;`, `&&`, `||`로 나뉜 단계마다 첫 명령(`program`: 폴더를 뺀 프로그램 이름, `text`: 프로그램부터 첫 파이프 앞까지)을 돌려준다. `command`, `exec`, `env`, `time`, `nice` 접두와 `VAR=` 대입은 건너뛰고, `cd`, `set`, `export`, `true`, `:`, `echo`, `printf`, `exit` 단계는 뺀다. 내장 도구 겹침 거부(`skills/code-skills.ts`), 명령 목록 겹침 거부(`projects/commands.ts`), 일상 명령 빠른 경로(`permissions/classifier.ts`)가 쓴다. 셸 문법을 해석하지 않으므로 이것만으로 안전을 판단하지 않는다
- `looksOnly(script)` / `looksOnlyOn(platform, script)` — `read-only.ts`. 스크립트의 모든 명령이 읽기만 하는지 글로 판정하는 순수 함수다. 허용 목록이고 모르면 false다(읽기 git, 버전 확인, 작업 폴더 안의 글 거르기). `$`, 백틱, 역슬래시, 괄호, glob, 쓰는 redirection, 자격 증명 이름의 경로, 작업 폴더 밖의 경로(짧은 옵션에 붙은 것도)가 있으면 false다. 버전 확인은 파이프의 첫 명령일 때만 읽기다. `looksOnlyOn`은 Windows에서 언제나 false다(스크립트를 POSIX sh로 읽기 때문이다). `run_command`의 승인 여부(`tools/approved.ts`의 `runsUnasked`)와 스킬 저장의 `only_looks` 거부가 쓴다
- `runsArguments(script)` — sh 스킬의 스크립트가 인자를 명령으로 실행하는지. 허용 목록이다: `$`나 백틱이 든 낱말은 글자 그대로의 `--` 뒤, 아무것도 실행하지 않는 셸 낱말(`echo`, `printf`, `[`, `test`, `cd` 등)의 인자, 대입의 오른쪽, `node`·`python`의 스크립트 경로 뒤에서만 false다
- `pathsLeaving(script, { cwd, roots, home, rootEntries })` — 스크립트가 적은 경로 가운데 `roots` 밖으로 나가는 것. `cd` 단계를 따라 가상의 작업 폴더를 옮기며 글로만 푼다. `/`로 시작하는 낱말은 첫 이름이 `rootEntries`(`/` 바로 아래의 이름들)에 있을 때만 경로로 본다. `/error TS/p` 같은 패턴이나 `/api/goals` 같은 주소를 거르기 위해서다. 첫 이름을 셸이 펼치는 낱말(`/*`, `/U*`)은 언제나 경로이고, 셸이 읽지 않는 heredoc의 주석(`/** …`, `// …`)은 글이다. 목록을 읽지 못했으면(`None`) 모두 경로로 본다
- `gitStateChange(script)` / `readOnlyGitStep(words)` / `gitBranchListArguments` — 읽기 git 명령의 표와, 스크립트에서 저장소를 바꿀 수 있는 첫 `git` 명령. `gitStateChange`는 하위 명령 앞의 `-C <폴더>`를 건너뛰고, `git archive`는 `-o`, `--remote`, `--exec` 없이 출력으로만 쓸 때 바꾸지 않는 것으로 본다. `looksOnly`는 둘 다 받지 않는다
- 하위 디렉터리 없음

## Invariants

- `activeCommands` 레지스트리는 `globalThis.__contextGeneractiveAgentShellProcessState`에 하나만 둔다. 번들 중복이나 dev reload로 모듈이 여러 번 평가돼도 exit hook은 하나만 설치된다
- process `'exit'` 훅이 `activeCommands`를 동기로 읽으므로, 레지스트리는 네이티브 `MutableHashSet`이어야 한다. force 경로의 kill은 동기로 시작한다
- 명령 환경은 `extendEnv: false`인 `commandEnvironment`를 쓴다. 이름이 `TOKEN`/`SECRET`/`PASSWORD`/`API_KEY`/`AUTH` 등에 맞는 변수는 명령에 넘기지 않는다(R14). `OTEL_*`도 넘기지 않는다. 넘기면 카드가 돌린 테스트의 worker span이 에이전트 수집기로 가고, `OTEL_EXPORTER_OTLP_HEADERS`에 든 인증 헤더도 명령에 보인다
- POSIX에서는 `detached: true`로 자체 프로세스 그룹을 만든다. 중지는 `SIGTERM`으로 시작하고 3000ms 뒤 `SIGKILL`을 보낸다. 셸이 스스로 끝나면 pipe가 닫힐 때까지 기다리되, 프로세스 그룹에 남은 프로세스가 없으면 100ms(`closeGraceMs`) 뒤 그만둔다. 그래서 `build &`처럼 셸보다 오래 도는 작업의 출력은 모두 받고, 그룹을 떠난 빌드 서버가 pipe를 붙잡아도 끝난 명령이 `timed_out`으로 바뀌지 않는다. Windows는 그룹을 볼 수 없어 pipe가 닫히거나 제한 시간이 될 때까지 기다린다. 중지 뒤에는 pipe와 `exitStatus`를 각각 최대 100ms만 기다린다
- 출력 캡처는 stream마다 앞 2KiB와 뒤 14KiB만 남기고, 생략한 바이트 수를 표시한다. 상한은 모델 컨텍스트 크기에 맞춘 값이다
- `runCommand`는 호스트 실행이다. 경로 규칙도 OS도 스크립트를 가두지 않는다. 승인되거나 읽기로 판정된 스크립트는 사용자 권한 그대로 돈다
- `read-only.ts`의 판정은 모두 허용 목록이고, 읽을 수 없는 글에는 조심스러운 쪽으로 답한다. 셸을 해석하지 않고 파일 시스템도 읽지 않는다. `looksOnly`의 false는 "위험하다"가 아니라 "승인 길로 간다"는 뜻이다. 프로그램의 표는 `satisfies`로 묶은 고정 조회 표라, 프로그램을 더하는 일은 표에 줄을 더하는 일이다
- `looksOnly`가 보장하지 않는 것: 저장소의 git 설정이 정한 프로그램(`core.fsmonitor`, diff driver)은 읽기 git 명령에서도 돈다. `PATH`에 있는 이름이 무엇을 가리키는지는 보지 않는다

## Side Effects

- 자식 프로세스 spawn: 셸(로그인 셸, `/bin/sh`, `cmd.exe`)로 명령을 실행한다. stdin은 ignore이고 stdout/stderr pipe를 drain한다
- 프로세스 시그널: `SIGTERM`/`SIGKILL`을 프로세스 그룹에 보낸다(타임아웃, 취소, `stopAllCommands`, process exit)
- 전역 상태: `globalThis.__contextGeneractiveAgentShellProcessState` 레지스트리를 변경하고 `process.once('exit')` 리스너를 설치한다
- 타이머: 명령 타임아웃 sleep, `onOutput`이 있으면 0.25초(1분 뒤 1초)마다 출력 읽기, kill grace 3s, close grace 100ms
- 환경 변수 읽기: `process.env`, `process.platform`, 홈/임시 디렉터리

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
