# Plan 057: 끊긴 호출 가운데 서버가 확인할 수 있는 것은 서버가 확인해 알린다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> **`git stash`를 쓰지 않는다**(worktree 사이에 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat 1d1f77d0..HEAD -- packages/memory-agent/src/loop packages/memory-agent/src/agent/orchestrator-message.ts packages/memory-agent/src/tools/background.ts packages/memory-agent/src/tools/files.ts packages/memory-agent/src/tools/approved.ts packages/memory-agent/src/files/text.ts`
> 계획 055의 `run_tool_calls` 옮기기는 예상한 것이다. 그 밖에 `cutCalls`, `CutCall`, `cutCallsMessage`의 모양이
> 바뀌었으면 STOP이다.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: LOW–MED (알림 글에 서버가 본 것을 더한다. 어떤 호출도 다시 실행하지 않는다)
- **Depends on**: 049 (merged). 053~056과 독립이지만 순서는 그 뒤다
- **Category**: feature (결정 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 ⑤)
- **Planned at**: commit `1d1f77d0`, 2026-12-04

## Why this matters

`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다 (2026-11-29)": "다시 뜬 뒤에 확인할 수 있는
도구(파일 쓰기, 명령 실행의 종료 코드와 출력 파일)는 서버가 확인해 결과를 정한다."

지금 끝을 남기지 못한 호출은 다음 run에 "결과를 알 수 없음"으로만 알려진다(읽기 도구는 "바뀐 것이 없다"). 모델이
매번 스스로 확인해야 하고, 그 확인이 또 도구 호출이다. 서버가 이미 가진 기록으로 답할 수 있는 것은 서버가 답한다.

## 정한 것 (바꾸지 않는다)

- 서버는 어떤 호출도 다시 실행하지 않는다. 기록과 파일의 지금 상태를 **읽기만** 한다.
- 확인은 다음 run이 알림을 만들 때 한다(`loop/run.ts`의 `modelStep`이 `cutCalls`를 읽은 직후). 시작할 때 따로
  돌지 않는다. 그래야 재시작, 연결 끊김, 취소 모두 같은 길을 쓴다. DB 표를 바꾸지 않는다. 확인 결과는 알림
  메시지에 들어가고, 그 메시지가 대화에 저장된다.
- 서버가 본 것은 "본 것"으로만 적는다. 파일 확인은 "지금 파일이 이 호출이 쓰려던 내용과 같다/옛 내용 그대로다"이지
  "호출이 성공했다"가 아니다. 모델에게 주는 글도 그렇게 쓴다.
- 확인할 수 없는 도구(MCP, 사용자 도구, `run_code`, 원격 검색 등)는 지금 글 그대로다.

## Current state

- 끊긴 호출: `src/loop/store.ts:150-171`(`CutCall`, `end: Option<{ outcome: "returned" | "failed", result }>`),
  `cutCalls`(약 377-389). `run_tool_calls`(migrations.ts:1007-1033)는 `name`, `arguments`(모델이 준 JSON 글),
  `run_id`, `started_at`을 가진다.
- 알림을 만드는 곳: `src/loop/run.ts` 약 855-885(`modelStep`), `RunSpec.cutCallsMessage`(약 189-192).
- 알림 글: `src/agent/orchestrator-message.ts:194-223`. `cutCallEnd`(197-204)가 `Returned:`/`Failed:`, 읽기 도구의
  "Did not finish. This tool only reads, so nothing changed…", 그 밖의 "Result unknown. The call started and no
  end was recorded…"를 고른다. 읽기 도구 목록은 `src/tools/effects.ts`의 `readOnlyToolNames`.
- 명령 실행: `run_command`(그리고 `run_skill`의 sh, `delegate_to_agent`)는 background binding이 있으면 언제나
  `background.start(binding, toolCallId, kind, …)`(`tools/approved.ts:291-322`)로 간다. `background_tasks`
  (migrations.ts:1050-1077)는 `UNIQUE (parent_run_id, tool_call_id)`이고, `start`(`tools/background.ts:271-365`)가
  작업을 띄우기 **전에** 행을 넣는다. 그래서:
  - 행이 없으면 명령은 시작되지 않았다(확실).
  - `completed`/`failed`면 `result`에 `exitCode`, `signal`, `status`, 잘린 stdout/stderr가 있다
    (`shell/run.ts:154-166`의 `CommandResult`). 0이 아닌 종료도 `completed`다.
  - `interrupted`면 재시작이 멈췄다(`background.ts:217-229`, `restartedResult` 139-140). 프로세스 그룹은
    `detached`라 서버가 강제 종료되면 살아남았을 수 있다.
  - binding이 없으면 inline으로 돌고 기록이 없다(확인 불가).
    `selectPrior`(260-269)가 `(run, toolCallId)`로 행을 찾는 예다. `parent_run_id`는 끊긴 호출의 `run_id`와 같은
    값인지 확인한다.
- 파일 도구(`src/tools/files.ts`): `write_file {path, content, expectedSha256?}`(없으면 새로 만들기, 있으면 바꾸기),
  `edit_file {path, oldText, newText, replaceAll?, expectedSha256?}`, `delete_file {path, expectedSha256}`, 프로젝트
  밖의 `write_outside_file`/`delete_outside_file`(같은 sha 뜻). 읽기는 `files/text.ts`의 `readTextFileEffect`
  (sha256을 준다). 주의:
  - 인자에 `[redacted:…]` 자리표시가 있으면 쓰기 전에 숨긴 값을 되돌린다(`files.ts:541-566`의 `keepingHidden`,
    614). 이때 인자와 디스크의 바이트가 다르다.
  - `edit_file`은 CRLF 파일에서 `\n`을 `\r\n`으로 바꾼다(610-612).
  - 바꾸기는 같은 폴더의 임시 파일(`.<name>.<uuid>.tmp`)에 쓰고 rename한다(`text.ts:273-315`).

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 `## 코드 규칙 (ratchet)`(계획 052)을 지킨다. 커밋 hook이 `ratchet check --staged`로 막는다.
- Effect v4 방식, 태그 유니온, 확인 결과는 `Data.TaggedEnum`으로 모델링한다. 파일 경로 검사는 파일 도구가 쓰는
  것과 같은 함수를 쓴다(프로젝트 밖으로 나가지 않는다). 줄바꿈만 바꾸는 편집 금지. 주석은 영어로.
- 모델에게 가는 글은 영어, 지금의 다른 알림 글과 같은 말투.
- commit 메시지는 한국어 conventional commit, 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  push, merge 하지 않는다.

## Steps

### Step 1: 확인의 자리를 만든다

1. 끝이 없는 끊긴 호출 하나를 받아 서버가 본 것을 돌려주는 함수를 `RunSpec`에 더한다(예:
   `checkCutCall(call) => Effect<CutCallCheck>`). `CutCallCheck`는 태그 유니온이다: `NotChecked`(지금 글 그대로),
   `NotStarted`, `Finished { result }`, `StoppedByRestart`, `FileHasIntended`, `FileUnchanged`, `FileOther`.
2. `modelStep`이 끝이 없는 호출마다 이 함수를 부르고 결과를 `cutCallsMessage`에 넘긴다. 함수가 실패하면
   `NotChecked`로 둔다(알림을 막지 않는다, 로그만).
3. `cutCallEnd`가 각 갈래의 글을 쓴다. 예:
   - `NotStarted`: "Did not run: the server has no record of it starting. Nothing changed."
   - `Finished`: "Finished after the cut, as recorded by the server:" + 기록된 결과
   - `StoppedByRestart`: "Stopped by the server restart while running. It may have done part of its work;
     check before running it again."
   - `FileHasIntended`: "Checked by the server after the cut: the file now has the content this call meant to
     write."
   - `FileUnchanged`: "Checked by the server after the cut: the file still has its old content, so the call did
     not take effect."
   - `FileOther`: "Checked by the server after the cut: the file matches neither its old content nor what this
     call meant to write; read it before going on."
4. 이 단계에서는 `chat.ts`가 넘기는 함수가 언제나 `NotChecked`를 돌려준다(동작이 바뀌지 않는다). 테스트:
   `tests/loop/run.test.ts`에 갈래마다 글이 들어가는 테스트(가짜 함수로).

**Verify**: `vp run memory-agent#typecheck`, 루트 `vp lint`,
`cd packages/memory-agent && vp test run --maxWorkers=4 tests/loop tests/golden`

**Commit**: `feat(loop): 끊긴 호출 알림에 서버가 확인한 것을 넣을 자리를 만든다`

### Step 2: 명령 실행을 확인한다

1. `run_command`, `run_skill`, `delegate_to_agent`의 끊긴 호출은 `background_tasks`에서 `(parent_run_id,
   tool_call_id)`로 행을 찾는다. 없음 → `NotStarted`. `completed`/`failed`/`cancelled` → `Finished { result }`
   (결과 글은 그 작업의 결과를 모델에게 줄 때와 같은 모양으로). `interrupted` → `StoppedByRestart`. `running` →
   `NotChecked`(다른 run이 아직 돌린다).
2. background binding 없이 inline으로 돈 호출은 행이 없어도 시작했을 수 있다. 이 경우를 `NotStarted`로 보지 않도록,
   그 run이 binding을 가졌는지(또는 그 도구가 언제나 binding으로 가는지) 확인할 방법을 찾는다. 찾지 못하면
   `NotStarted` 갈래를 쓰지 않고 `NotChecked`로 두고 보고한다.
3. 테스트: 세 경우(행 없음, 끝난 행, 재시작이 멈춘 행).

**Verify**: Step 1과 같고 `tests/agents/background-tasks.test.ts`를 더한다.

**Commit**: `feat(agent): 끊긴 명령 실행은 서버가 기록으로 확인해 알린다`

### Step 3: 파일 쓰기를 확인한다

1. `write_file`, `edit_file`, `delete_file`, `write_outside_file`, `delete_outside_file`의 끊긴 호출을 확인한다.
   인자를 그 도구의 입력 Schema로 디코드하고, 파일 도구와 같은 경로 해석으로 지금 파일을 읽는다.
   - `write_file`: 지금 sha가 `sha256(content)`면 `FileHasIntended`. `expectedSha256`이 있고 지금 sha가 그것이면
     `FileUnchanged`. 새로 만들기(`expectedSha256` 없음)에서 파일이 없으면 `FileUnchanged`. 그 밖은 `FileOther`.
   - `delete_file`/`delete_outside_file`: 파일이 없으면 `FileHasIntended`, 지금 sha가 `expectedSha256`이면
     `FileUnchanged`, 그 밖은 `FileOther`.
   - `edit_file`: `expectedSha256`이 있고 지금 sha가 그것이면 `FileUnchanged`. 그 밖은 `NotChecked`(편집의 결과
     내용을 확실히 다시 만들 수 없다).
2. 인자의 `content`에 `[redacted:` 자리표시가 있으면 `NotChecked`(디스크 바이트와 다르다).
3. 경로가 프로젝트나 허용된 곳을 벗어나거나 읽기가 실패하면 `NotChecked`.
4. 테스트: 쓰기의 세 결과, 지우기의 두 결과, 자리표시가 있는 쓰기.
5. 문서: `docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다" 끝에 한 항목: 서버가 끊긴 명령 실행과
   파일 쓰기/지우기를 기록과 파일 sha로 확인해 알림에 적는다. 어떤 호출도 다시 실행하지 않는다. 편집과 확인할 수
   없는 도구는 "결과 모름" 그대로다(2026-12-04, 계획 057). `src/loop/README.md`가 알림을 적으면 맞춘다.

**Verify**: Step 1과 같고 `tests/file-tools.test.ts`를 더한다.

**Commit**: `feat(agent): 끊긴 파일 쓰기와 지우기는 서버가 파일을 보고 알린다`

## Scope

- **In**: `src/loop/run.ts`, `src/loop/store.ts`(타입만), `src/agent/orchestrator-message.ts`, `src/agent/chat.ts`
  (함수를 넘기는 곳), 확인을 담을 새 모듈 하나(예: `src/agent/cut-call-check.ts`), `src/tools/background.ts`(읽기
  함수가 필요하면 하나), 그 테스트, `docs/decisions.md`, README.
- **Out**: DB 표와 migration, 호출을 다시 실행하는 어떤 것, 확인할 수 없는 도구, `plans/**`.

## Done criteria

- 세 Verify가 통과한다.
- `ratchet check --base <이 계획을 시작한 HEAD> --head HEAD --color never; echo $?`가 `0`을 낸다.
- commit은 셋이다.

## STOP conditions

- `background_tasks.parent_run_id`가 끊긴 호출의 `run_id`와 다른 값이고, 둘을 이을 방법이 없다.
- 파일 경로 해석을 파일 도구와 같은 함수로 할 수 없다(검사를 다시 써야 한다).
- `modelStep`에서 효과를 더 부르면 알림이 늦어져 기존 테스트의 순서가 깨진다.

## Report back

commit hash, Verify 결과, 계획과 달리 한 것, Step 2의 inline 실행을 어떻게 다뤘는지, 확인하지 못한 것.
