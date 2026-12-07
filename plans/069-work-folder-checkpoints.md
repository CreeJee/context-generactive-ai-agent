# Plan 069: 채팅 run이 작업 폴더를 바꾸기 직전에 되돌리기 지점을 찍는다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> **`git stash`를 쓰지 않는다**(worktree 사이에 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **시작 기준점 (가장 먼저)**: `BASE=$(git rev-parse HEAD)`를 적어 둔다.
>
> **Drift check (먼저 실행)**: 아래 "Current state"의 발췌를 지금 코드와 맞춰 본다. 공백·줄바꿈의 차이와 ±5줄의
> 위치 차이는 drift가 아니다. 채팅 run의 hook 목록에서 `...gate`의 자리, `RunHook.admit`의 인자, `run_command`의
> plan이 읽기 호출을 `Ungated`로 정하는 것이 달라졌으면 STOP이다.

## Status

- **Priority**: P1
- **Effort**: M–L
- **Risk**: MED (사용자 저장소의 git 객체 저장소에 객체와 숨은 ref를 쓴다. 사용자의 index, HEAD, 브랜치, stash는
  건드리지 않아야 한다. 되돌리기는 작업 폴더의 파일을 덮어쓴다)
- **Depends on**: 없음. 070이 이 계획 뒤에 온다(샌드박스를 걷어내기 전에 되돌릴 수단이 먼저 있어야 한다).
- **Category**: feature (작업 폴더 보호)
- **Planned at**: commit `c856de3b`, 2026-12-06

## Why this matters

사용자가 샌드박스를 걷어내기로 했다(계획 070). 지키려는 것은 "작업 폴더가 망가지지 않는 것"이라고 정했다
(2026-12-06). 명령을 글로 스캔하는 것은 벽이 아니다. `pnpm test`는 일상 명령으로 통과하지만 에이전트가 그 직전에
테스트 파일이나 `package.json`의 스크립트를 고쳤을 수 있다. 그래서 작업 폴더는 **망가진 뒤에 되돌릴 수 있는 것**으로
지킨다.

카드는 이미 사본(card worktree)에서 돌고 owner가 commit과 merge를 하므로 사용자 폴더가 지켜진다. 채팅 run은
사용자 폴더에서 바로 돌고, 엔진에는 파일을 되돌리는 기능이 없다(`packages/memory-agent/src`에서 `checkpoint`를
찾으면 대화 기록의 snapshot만 나온다). T3 Code에는 같은 개념(`apps/server/src/checkpointing`)이 있고, 2026-12-02에
정한 방향은 t3code의 개념을 따르는 것이다.

## Current state

**채팅 run의 hook 목록.** `packages/memory-agent/src/agent/chat.ts:2538-2576`:

```
        const hooks: ReadonlyArray<RunHook<RunStore | SecureRandom.SecureRandom>> = [
          delivery.hookFor({ projectId, sessionId, runId }),
          ...
          // Before the gate, so a refused repeat is never reviewed or put to the user.
          yield* repeatGuardHook,
          ...gate,
          notifications.hookFor(sessionId, runId),
          toldDispatches.hookFor(sessionId, runId),
          yield* recorder.hookFor(answers),
          ...
```

**gate가 호출을 받는 자리.** `packages/memory-agent/src/loop/run.ts:143-154`:

```
  /**
   * A gate for a call whose arguments fit its tool: its decision, or none to let the next gate
   * decide. A call that every gate lets through runs. `written` is the arguments as the model wrote
   * them, which the stored message keeps, or as its tool's plan rewrote them (`CallPlan`). `gated`
   * is false for a call its plan runs as a tool without approval would, which no gate asks about.
   */
  readonly admit?: (
    scope: RunScope,
    call: StepCall,
    written: string,
    gated: boolean,
  ) => Effect.Effect<Option.Option<Admission<StoredInterruptPayload>>, RunFailed, R>;
```

`RunScope`(run.ts:85-97)는 `threadId`, `runId`, `emit`, `inBackground`를 가진다.

**읽기 명령은 `gated`가 false다.** `packages/memory-agent/src/tools/approved.ts:532-544`의 `run_command`는 plan에서
`access === "read"`인 호출을 `CallPlan.Ungated`로 정한다. 계획 070 뒤에는 조건이 "읽기만 하는 스크립트"로 바뀌지만
`Ungated`인 것은 같다. 프로젝트 안에 떨어지는 `write_outside_file`·`delete_outside_file`도 `Ungated`다
(`projectChange`, approved.ts:169-181). 이것은 쓰기다.

**카드와 서브에이전트의 run은 다른 hook 목록을 쓴다.** `packages/memory-agent/src/subagents/subagents.ts:828`. 카드는
card worktree에서 돈다(`project.toolFence?.userRoot`가 있다).

**git을 부르는 기존 코드.** `packages/memory-agent/src/kanban/git-worktrees.ts`는 `findExecutable("git")`(159행)로 git을
찾고, 사용자의 work tree·index·브랜치를 건드리지 않으려고 `commit-tree`와 `update-ref`로 쓴다(파일 머리 주석,
50-57행). `packages/memory-agent/src/files/git-grep.ts:11`에 `gitEnvironment`가 있다. 실행자는 두 파일을 읽고 git을
띄우는 방식(실행 파일 찾기, 환경 변수, 종료 코드 읽기, commit의 작성자 정보를 주는 법)을 그대로 따른다.

## 설계 (정한 것, 바꾸지 않는다)

1. **무엇을 찍는가.** 프로젝트가 든 git 저장소의 work tree 전체다. 추적되는 파일과, 추적되지 않지만 git이 무시하지
   않는 파일이 든다. git이 무시하는 파일(`.env`, `node_modules`, 빌드 산출물)은 들지 않는다.
2. **어떻게 찍는가.** 사용자의 index, HEAD, 브랜치, stash를 건드리지 않는다.
   - 저장소 top은 `git -C <project.root> rev-parse --show-toplevel`로 얻는다.
   - 사용자의 index 파일(`git rev-parse --git-path index`)을 scope가 끝나면 지워지는 임시 폴더에 복사한다. 처음부터
     만든 index는 stat 캐시가 없어 모든 파일을 다시 읽으므로 복사한다. index 파일이 없으면(새 저장소) 빈 채로 시작한다.
   - `GIT_INDEX_FILE=<복사본>` 아래에서 top을 cwd로 `git add -A`, `git write-tree`를 돈다.
   - `git commit-tree <tree> [-p <HEAD>] -m "checkpoint <sessionId>/<runId>"`. HEAD가 없으면(첫 commit 전) `-p`를 뺀다.
     작성자 정보는 사용자 설정에 기대지 않고 환경 변수로 고정값을 준다(`git-worktrees.ts`가 commit을 만들 때 쓰는
     방식이 있으면 그것을 따른다).
   - `git update-ref refs/context-agent/checkpoints/<sessionId>/<key> <commit>`. `key`는 run이 찍은 것이면 `runId`다.
   - `sessionId`와 `key`는 ref 이름이 되므로 `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`에 맞을 때만 찍는다
     (`git-worktrees.ts:71`의 `KanbanId`와 같은 꼴).
3. **언제 찍는가.** 채팅 run마다 많아야 한 번, 작업 폴더를 바꿀 수 있는 첫 호출이 실행되기 직전이다.
   - `RunHook`의 `admit`으로 만든다. 늘 `Option.none()`을 돌려주고(아무것도 막지 않는다), 채팅 run의 hook 목록에서
     `...gate` **바로 뒤**에 둔다. gate가 묻거나 막은 호출은 뒤 hook까지 오지 않으므로, 실행될 호출에서만 찍힌다.
   - 바꿀 수 있는 호출: `write_file`, `edit_file`, `delete_file`, `write_outside_file`, `delete_outside_file`,
     `save_code_skill`, `run_skill`, `run_code`, `run_subagent`, `resume_subagent`, `delegate_to_agent`, 그리고
     `gated`가 true인 `run_command`. `run_command`만 `gated`를 본다(읽기 명령은 찍지 않는다).
   - 이 이름 목록은 `tools/effects.ts`의 `builtinToolEffects` 옆에 `satisfies`로 묶인 표로 둔다(모든 내장 도구가
     "작업 폴더를 바꿀 수 있다/없다" 중 하나를 갖게 해서 새 도구가 빠지지 않게 한다). MCP 도구와 그 밖의 모르는
     이름은 찍지 않는다.
   - run 안에서 이미 찍었는지는 `Ref`로 든다. 찍기가 건너뛰어졌어도(아래 5) 그 run에서 다시 시도하지 않는다.
4. **어디에 붙이는가.** 채팅 run의 hook 목록 한 곳뿐이다. `subagents.ts`의 목록에는 붙이지 않는다. 채팅이 띄운
   서브에이전트는 부모의 `run_subagent` 호출에서 찍힌 지점이 덮는다. 카드는 사본에서 돈다.
5. **찍지 못하면 일을 막지 않는다.** git이 없거나, 저장소가 아니거나, 명령이 실패하거나, 30초를 넘기면 그 run은
   지점 없이 진행한다. `work_checkpoint_skipped`를 이유의 태그만 붙여 warning으로 남긴다(경로와 git의 stderr는
   남기지 않는다). 오류 채널을 넓히지 않는다.
6. **되돌리기.** `restore(project, sessionId, key)`:
   - 그 대화에 도는 run이 있으면 거절한다(`agent/live-runs.ts`).
   - 먼저 지금 상태를 `key = before-restore-<uuid>`로 찍는다. 이것이 실패하면 되돌리지 않는다(되돌리기 자체를
     되돌릴 수 없게 되므로).
   - 지점에는 없고 지금은 있는 파일(`git diff --name-only -z --diff-filter=A <지점> <지금 찍은 것>`)을 지운다.
   - 지점과 다르거나 지금 없는 파일(`--diff-filter=MDT`)만 임시 index에 `git read-tree <지점>`을 한 뒤
     `git checkout-index -f -z --stdin`으로 되살린다. 같은 파일은 건드리지 않는다(mtime을 바꾸지 않으려고).
   - HEAD, 브랜치, 사용자의 index는 건드리지 않는다. 결과에 지점을 찍을 때의 HEAD와 지금의 HEAD를 함께 준다
     (에이전트가 commit이나 checkout을 했으면 다르다).
7. **보관.** 찍을 때마다 그 대화의 ref를 새것부터 50개만 남기고 지운다(`git for-each-ref --sort=-creatordate`).
8. **사용자가 쓰는 길.** 이 계획에서는 CLI만 둔다: `context-agent checkpoints list <sessionId>`와
   `context-agent checkpoints restore <sessionId> <key>`. `list`는 key, 찍은 시각, 그때의 HEAD를 준다. 화면은
   t3code fork 쪽에서 이 서비스를 부르게 하고 이 계획에서는 만들지 않는다(main의 채팅 화면은 동결됐다).
   에이전트에게 되돌리기 도구를 주지 않는다.

## 하지 않는 것 (빚으로 적는다)

- git 저장소가 아닌 프로젝트, git이 무시하는 파일, submodule과 안쪽의 다른 저장소, 저장소 밖의 변경은 되돌리지 못한다.
  git이 무시하는 파일은 사용자가 받아들였다(2026-12-06: `.env` 같은 것은 자격 증명 규칙이 접근을 막고, 나머지는
  대개 지워도 되는 캐시다).
- 에이전트가 옮긴 HEAD나 브랜치는 되돌리지 않는다. 사용자가 받아들였다(2026-12-06: 브랜치를 옮기는 일은
  worktree에서 한다).
- 지워진 대화의 ref는 남는다(대화마다 50개까지).
- HTTP API와 화면.
- 카드 agent가 사본 밖의 사용자 폴더를 고치는 것은 이 지점이 덮지 않는다(070의 "남는 한계").

## 이 저장소의 규칙 (지킨다)

- AGENTS.md 코드 규칙: `let`/`while`/`throw`/`switch`/`"key" in`/lint-disable/nanoid 금지. Effect v4, typed error,
  분기는 `Match`나 `Option.match`. 포맷팅만 하는 수정 금지.
- 주석은 영어, 쉬운 말. 새 주석에 계획 번호를 쓰지 않는다. decisions.md와 README는 한국어.
- 커밋 메시지는 한국어 conventional commit이고 끝에 실행하는 모델의 `Co-Authored-By` 줄을 붙인다.
  `git add -A`, `git commit -a`, `--no-verify` 금지. 자기 경로만 stage한다.
- 테스트는 `--maxWorkers=4`로 돌린다.
- **테스트는 임시 폴더에 만든 저장소에서만 git을 돌린다.** 이 저장소나 사용자의 다른 저장소에 ref를 쓰지 않는다.

## Worktree 준비 (Step 1 전에 한 번)

```
vp install
vp config
git checkout -- AGENTS.md   # vp config가 고쳐 쓰므로 되돌린다
cp /Users/creejee/etc/context-generactive-agent/packages/turbovec/memory-turbovec.node packages/turbovec/
BASE=$(git rev-parse HEAD)
```

## Steps

### Step 1: 지점을 찍고 읽는 서비스

새 폴더 `packages/memory-agent/src/checkpoints/`에 `work-checkpoints.ts`와 `README.md`(다른 폴더의 README와 같은
절: Overview, Interface, Invariants, Side Effects, Verification)를 둔다.

- `WorkCheckpoints` 서비스: `take({ root, sessionId, key })`는 `Option<{ key, commit, head: string | null }>`을 준다
  (설계 2, 5, 7). `list({ root, sessionId })`는 새것부터 준다.
- git을 띄우는 방식은 `git-worktrees.ts`를 따른다. 그 파일의 도우미를 밖으로 빼야 하면 동작을 바꾸지 않고 뺀다.

테스트 `packages/memory-agent/tests/checkpoints/work-checkpoints.test.ts`(임시 폴더의 저장소):

- 추적 파일을 고치고 새 파일을 만든 뒤 `take` → ref가 생기고 그 tree에 두 파일의 지금 내용이 있다.
- `take` 앞뒤로 `git status --porcelain`, `git rev-parse HEAD`, `git stash list`, `git diff --cached --name-only`가
  같다(사용자의 index와 HEAD를 건드리지 않는다).
- stage만 해 둔 변경이 있는 저장소에서도 위가 같다.
- `.gitignore`에 든 파일은 tree에 없다.
- 첫 commit이 없는 저장소에서 찍힌다(부모 없는 commit).
- 저장소가 아닌 폴더에서는 `Option.none()`이고 실패하지 않는다.
- 51번 찍으면 ref가 50개다.
- `sessionId`가 `a/b`이면 찍지 않는다.

**Verify**:

```
vp run memory-agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 tests/checkpoints/work-checkpoints.test.ts
```

커밋: `feat(checkpoints): 작업 폴더의 되돌리기 지점을 숨은 ref에 찍는다`

### Step 2: 채팅 run이 바꾸기 직전에 찍는다

- `tools/effects.ts`에 "작업 폴더를 바꿀 수 있는 도구" 표를 더한다(설계 3). `builtinToolEffects`의 모든 이름이
  표에 있어야 타입이 통과하게 한다.
- `checkpoints/`에 `hookFor({ project, sessionId })`를 둔다: `admit`만 가진 `RunHook`(설계 3, 5).
  key는 `scope.runId`다. 카드처럼 `project.toolFence?.userRoot`가 있으면 아무것도 하지 않는 hook을 준다.
- `agent/chat.ts`의 hook 목록에서 `...gate` 바로 뒤에 넣는다. 서비스를 layer에 더한다(같은 파일에서
  `PermissionGate`가 들어오는 길을 따른다).

테스트(채팅 run을 실제로 돌리는 기존 테스트 지원을 쓴다. `tests/support/`와 `tests/run-command.test.ts`,
`tests/permission/`을 읽고 고른다):

- `write_file`을 부르는 run 뒤 ref가 하나 있고, 그 tree에는 쓰기 **전**의 내용이 있다.
- 읽기 도구(`read_file`)와 읽기 `run_command`만 부른 run 뒤에는 ref가 없다.
- 두 번 쓰는 run 뒤에도 ref는 하나다.
- `ask` 모드에서 사용자가 거절한 `run_command` 뒤에는 ref가 없다.
- `ask` 모드에서 승인한 뒤 이어진 run에서 ref가 생긴다(승인 뒤 재개된 run에서도 `admit`이 gate를 지나 이 hook에
  오는지 본다. 오지 않으면 STOP).

**Verify**:

```
vp run memory-agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 tests/checkpoints tests/run-command.test.ts tests/permission
```

커밋: `feat(checkpoints): 채팅 run이 작업 폴더를 바꾸기 직전에 되돌리기 지점을 찍는다`

### Step 3: 되돌리기와 CLI

- `WorkCheckpoints.restore`(설계 6). 결과: `{ restored: number, removed: number, headThen, headNow, undoKey }`.
- CLI `checkpoints list|restore`(설계 8). `packages/memory-agent/src/cli/`의 README와 기존 명령(`compact.ts`)을 읽고
  같은 방식으로 등록한다. 사용자에게 보이는 문구는 `lint/wording`을 지킨다.

테스트:

- 찍고 → 파일 하나를 고치고, 하나를 지우고, 하나를 새로 만든 뒤 `restore` → 셋 다 찍을 때와 같다.
- 바뀌지 않은 파일의 mtime이 그대로다.
- git이 무시하는 파일은 그대로 남는다.
- `restore`가 돌려준 `undoKey`로 다시 `restore`하면 되돌리기 전 상태가 된다.
- `restore` 앞뒤로 `git rev-parse HEAD`와 브랜치 목록이 같다.
- 도는 run이 있는 대화는 거절한다.

**Verify**:

```
vp run memory-agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 tests/checkpoints tests/cli
```

커밋: `feat(checkpoints): 되돌리기 지점으로 작업 폴더를 되돌리는 CLI를 둔다`

### Step 4: 시간 재기와 문서

- 이 저장소의 사본(임시 폴더에 `git worktree add --detach`)에서 `take`가 걸리는 시간을 세 번 잰다. Report back에
  적는다. 중앙값이 5초를 넘으면 STOP이다(설계를 다시 본다).
- `docs/decisions.md` 맨 끝에 "채팅 run은 작업 폴더를 바꾸기 직전에 되돌리기 지점을 찍는다 (2026-12-06)"를 쓴다:
  계기(샌드박스 제거, 사용자가 정한 보호 대상), 설계 1–8, 검토하고 버린 안(채팅도 사본에서 돌리기: git이 추적하지
  않는 `.env`·`node_modules` 때문에 경로 바꿔 쓰기가 계속 필요하다), "하지 않는 것".
- `packages/memory-agent/src/agent/README.md`와 `tools/README.md`에 hook과 표를 한 줄씩 더한다.

커밋: `docs(checkpoints): 되돌리기 지점의 결정과 잰 시간을 적는다`

## 완료 조건

- 위 Verify가 모두 통과한다.
- `vp run memory-agent#test:unit`과 `vp run memory-agent#test:feature`에서 새로 깨진 테스트가 없다(`$BASE`에서도
  깨지던 것은 Report back에 적는다).
- `ratchet check --base $BASE --head HEAD`가 exit 0이다.

## STOP conditions

- Drift check에 적은 것이 달라졌다.
- 승인 뒤 재개된 run에서 `admit`이 이 hook까지 오지 않는다.
- `full` 모드에서 쓰기 `run_command`의 `gated`가 false다(설계 3의 `run_command` 판별이 성립하지 않는다).
- `take`가 사용자의 index나 HEAD를 바꾸는 경우를 찾았다.
- 이 저장소에서 `take`의 중앙값이 5초를 넘는다.
- CLI에 명령을 더하는 길이 `compact.ts`와 같은 꼴이 아니다.

## Report back

- 단계별 commit, 잰 시간 셋, STOP에 걸린 것, `$BASE`에서도 깨지던 테스트, 계획과 다르게 한 것과 이유.
