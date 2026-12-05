# checkpoints

## Overview

`packages/memory-agent/src/checkpoints`는 프로젝트 작업 폴더의 되돌리기 지점을 다룬다. 지점은 프로젝트가 든 git 저장소에 commit으로 남고, 숨은 ref `refs/context-agent/checkpoints/<sessionId>/<key>`가 가리킨다. 지점에는 work tree 전체가 든다. 추적되는 파일과, 추적되지 않지만 git이 무시하지 않는 파일이다. git이 무시하는 파일은 들지 않는다.

결정의 이유는 `docs/decisions.md` "채팅 run은 작업 폴더를 바꾸기 직전에 되돌리기 지점을 찍는다 (2026-12-06)"에 있다.

## Interface

- `WorkCheckpoints` — 지점을 찍고 읽는 서비스(`WorkCheckpoints.layer`). `FileSystem`, `Path`, `ChildProcessSpawner`가 필요하다.
  - `take({ root, sessionId, key })` — 지금의 work tree를 지점으로 찍고 `Option<WorkCheckpoint>`를 준다. 찍지 못하면 `Option.none()`이고 실패하지 않는다.
  - `list({ root, sessionId })` — 그 대화의 지점을 새것부터 준다(`ListedCheckpoint[]`). 저장소를 읽지 못하면 빈 배열이다.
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
- 지점은 저장소 전체를 담는다. 프로젝트 root가 저장소의 하위 폴더여도 그렇다.

## Side Effects

- 사용자 저장소의 git 객체 저장소에 blob, tree, commit을 쓴다.
- `refs/context-agent/checkpoints/` 아래의 ref를 만들고 지운다.
- 시스템 임시 폴더에 `work-checkpoint-` 폴더를 만들고 scope가 끝나면 지운다.
- git 프로세스를 띄운다(지점 하나에 여덟 번 안팎).

## Verification

- `packages/memory-agent/tests/checkpoints/work-checkpoints.test.ts` — 임시 폴더의 저장소에서 찍기, 사용자의 git 상태 보존, 첫 commit 전의 저장소, 저장소가 아닌 폴더, 50개 보관을 확인한다.
