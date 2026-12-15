# checkpoints

## Overview

`packages/memory-agent/src/checkpoints`는 프로젝트 작업 폴더의 되돌리기 지점을 다룬다. 지점은 프로젝트가 든 git 저장소에 commit으로 남고, 숨은 ref `refs/context-agent/checkpoints/<sessionId>/<key>`가 가리킨다. 지점에는 work tree 전체가 든다. 추적되는 파일과, 추적되지 않지만 git이 무시하지 않는 파일이다. git이 무시하는 파일은 들지 않는다.

결정의 이유는 `docs/decisions.md` "채팅 run은 작업 폴더를 바꾸기 직전에 되돌리기 지점을 찍는다 (2026-12-06)"에 있다.

## Interface

- `WorkCheckpoints` — 지점을 찍고 읽는 서비스(`WorkCheckpoints.layer`). `FileSystem`, `Path`, `ChildProcessSpawner`가 필요하다.
  - `take({ root, sessionId, key })` — 지금의 work tree를 지점으로 찍고 `Option<WorkCheckpoint>`를 준다. 찍지 못하면 `Option.none()`이고 실패하지 않는다.
  - `list({ root, sessionId })` — 그 대화의 지점을 새것부터 준다(`ListedCheckpoint[]`). 저장소를 읽지 못하면 빈 배열이다.
  - `hookFor({ project, sessionId })` — 채팅 run 하나의 `RunHook`을 준다. `admit`만 가지고 늘 `Option.none()`을 돌려준다(아무것도 막지 않는다). 작업 폴더를 바꿀 수 있는 첫 호출(`tools/effects.ts`의 `changesWorkFolder`)이 실행되기 직전에 `key = runId`로 한 번 찍는다. `project.toolScope?.boardRun`이 있으면(보드가 띄운 run: 카드 agent, 검증자, 충돌 해결자) 아무것도 하지 않는 hook을 준다. 사본에서 돌아도 그 표시가 없는 run은 지점을 찍는다.
  - `restore({ root, sessionId, key, running })` — 작업 폴더를 지점 `key`의 상태로 되돌리고 `WorkRestore`를 준다. 실패는 `CheckpointRestoreRefused`다. `running`은 그 대화의 run이 도는지 알려 주는 Effect이고 부르는 쪽이 준다. CLI는 DB의 run 기록으로 답한다(`cli/checkpoints.ts`).
- `WorkRestore` — `restored`(되살린 파일 수), `removed`(지운 파일 수), `headThen`(지점을 찍을 때의 HEAD), `headNow`(지금의 HEAD), `undoKey`(되돌리기 직전에 찍은 지점의 key).
- `CheckpointRestoreRefused` — `reason`은 `run_in_progress` | `checkpoint_not_found` | `undo_not_taken` | `restore_failed`. 앞의 셋은 파일을 바꾸지 않았다. `restore_failed`는 일부 파일을 바꿨을 수 있고, 직전 상태는 그 대화의 가장 새 `before-restore-…` 지점에 있다.
- `WorkCheckpoint` — `key`, `commit`(work tree를 담은 commit), `head`(찍을 때의 HEAD, 첫 commit 전이면 null).
- `ListedCheckpoint` — `WorkCheckpoint`에 `takenAt`(ISO 8601)을 더한 것.
- `CheckpointSlot` — `take`의 입력(`root`, `sessionId`, `key`).
- 하위 디렉터리 없음

## Invariants

- 찍기는 사용자의 index, HEAD, 브랜치, stash를 건드리지 않는다. 파일은 사용자 index의 복사본(`GIT_INDEX_FILE`)에 `git add -A`로 더하고, commit은 `commit-tree`와 `update-ref`로 쓴다. 복사본은 scope가 끝나면 지워지는 임시 폴더에 둔다.
- index를 복사하는 이유는 git이 "바뀌지 않은 파일" 기록을 index에 두기 때문이다. 처음부터 만든 index는 모든 파일을 다시 읽는다.
- `sessionId`와 `key`는 ref 이름이 되므로 `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`에 맞을 때만 찍는다.
- 찍지 못해도 부른 쪽을 막지 않는다. git이 없거나, 저장소가 아니거나, id가 맞지 않거나, 명령이 실패하거나, 30초를 넘기면 `work_checkpoint_skipped`를 이유의 태그만 붙여 warning으로 남긴다. 경로와 git의 출력은 로그에 쓰지 않는다.
- commit의 작성자는 환경 변수로 고정한다(`context-agent`). 사용자의 git 설정에 이름이 없어도 찍힌다.
- 찍을 때마다 그 대화의 ref를 새것부터 50개만 남기고 지운다. 방금 찍은 ref는 지우지 않는다. git의 날짜는 초 단위라서 같은 초에 찍힌 지점은 ref 이름 순서로 가린다.
- run의 hook은 run마다 많아야 한 번 찍는다. 찍지 못했어도 그 run에서 다시 시도하지 않는다. 한 step에서 함께 들어온 호출은 첫 호출이 찍기를 끝낼 때까지 기다린다.
- hook은 채팅 run의 hook 목록에서 권한 승인 훅 바로 뒤에 둔다(`agent/chat.ts`). 권한 승인 훅이 묻거나 막은 호출은 hook까지 오지 않으므로 실행될 호출에서만 찍힌다. 서브에이전트와 카드의 hook 목록(`subagents/subagents.ts`)에는 붙이지 않는다. 채팅이 띄운 서브에이전트는 부모의 `run_subagent` 호출에서 찍힌 지점이 덮는다.
- `run_command`는 `requiresApproval`이 true인 호출에서만 찍는다. 읽기만 하는 스크립트는 plan이 `WithoutApproval`로 정한다. MCP 도구와 내장 도구가 아닌 이름은 찍지 않는다.
- 되돌리기는 먼저 지금 상태를 `before-restore-<uuid>`로 찍는다. 이것이 실패하면 되돌리지 않는다. 되돌리기 자체를 되돌릴 수 없게 되기 때문이다.
- 되돌리기는 지점과 지금 찍은 것의 차이만 손댄다. 지점에 없고 지금 있는 파일은 지우고, 다르거나 없어진 파일만 임시 index에 `read-tree`한 뒤 `checkout-index`로 되살린다. 같은 파일은 건드리지 않아 mtime이 그대로다. git이 무시하는 파일은 어느 지점에도 없으므로 그대로 남는다.
- 되돌리기는 `.gitignore` 파일부터 지점의 것으로 맞춘 뒤, 지울 파일을 `git check-ignore`에 물어 지점의 규칙이 무시하는 파일은 지우지 않는다. 그런 파일은 지점에 든 적이 없고, 그 뒤에 무시 규칙이 바뀌어 새 파일처럼 보이는 것뿐이다(`.gitignore`에서 줄이 빠진 `.env`).
- 되돌리기는 HEAD, 브랜치, 사용자의 index를 건드리지 않는다. 지점에 없는 파일이 폴더이면(안쪽의 다른 저장소) 지우지 않는다. 파일을 지워 비게 된 폴더는 남는다.
- 그 대화에 도는 run이 있으면 되돌리지 않는다.
- 지점은 저장소 전체를 담는다. 프로젝트 root가 저장소의 하위 폴더여도 그렇다.
- 지점은 run이 도는 폴더의 checkout을 담는다. worktree에서 시작한 대화의 지점은 그 worktree의 것이고, CLI의 나열과 되돌리기도 그 폴더를 쓴다(`cli/checkpoints.ts`가 `sessions/run-project.ts`의 `runFolder`로 정한다). ref는 저장소의 모든 checkout이 함께 본다.

## Side Effects

- 사용자 저장소의 git 객체 저장소에 blob, tree, commit을 쓴다.
- `refs/context-agent/checkpoints/` 아래의 ref를 만들고 지운다.
- 시스템 임시 폴더에 `work-checkpoint-` 폴더를 만들고 scope가 끝나면 지운다.
- git 프로세스를 띄운다(지점 하나에 여덟 번 안팎).
- 되돌리기는 작업 폴더의 파일을 지우고 덮어쓴다.

## Verification

- `packages/memory-agent/tests/checkpoints/work-checkpoints.test.ts` — 임시 폴더의 저장소에서 찍기, 사용자의 git 상태 보존, 첫 commit 전의 저장소, 저장소가 아닌 폴더, 50개 보관, 되돌리기와 되돌리기의 되돌리기, 도는 run이 있을 때의 거절을 확인한다.
- `packages/memory-agent/tests/checkpoints/chat-run.test.ts` — 채팅 run을 돌려, 첫 쓰기 전에 한 번 찍히는지, 읽기만 한 run과 거절된 명령에서는 찍히지 않는지, 승인 뒤 이어진 run에서 찍히는지 확인한다.
- `packages/memory-agent/tests/cli/checkpoints.test.ts` — 앱이 연 저장소를 CLI 조립으로 읽어 지점을 나열하고 되돌리는지, run이 도는 동안 거절하는지 확인한다.
