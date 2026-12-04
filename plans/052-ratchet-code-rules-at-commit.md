# Plan 052: 코드 규칙을 ratchet rule 블록으로 AGENTS.md에 두고 커밋할 때 검사한다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> **`git stash`를 쓰지 않는다**(worktree 사이에 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat 005f1d0c..HEAD -- AGENTS.md .vite-hooks docs/decisions.md`
> `AGENTS.md`나 `.vite-hooks/pre-commit`이 바뀌었으면 "Current state"와 비교한다. 이미 `## 코드 규칙 (ratchet)`
> 절이나 ratchet 줄이 있으면 STOP이다.

## Status

- **Priority**: P1 (뒤의 계획 053~056이 이 검사를 완료 조건으로 쓴다)
- **Effort**: S
- **Risk**: LOW (문서와 git hook 한 줄. 이미 있던 코드는 검사하지 않는다)
- **Depends on**: —
- **Category**: DX / 규칙 강제
- **Planned at**: commit `005f1d0c`, 2026-12-04

## Why this matters

이 저장소에는 사용자가 정한 코드 규칙이 있다: `let`, `while`, `throw`, `switch`, `"key" in obj`, lint 끄기
주석, nanoid를 새 코드에 쓰지 않는다. 지금은 계획 문서와 리뷰로만 지켜서, 실행자가 어기면 검토자가 손으로
찾아야 한다.

ratchet(`~/.cargo/bin/ratchet`, 0.1.5)은 markdown 안의 ` ```rule ` 블록을 읽어, 커밋할 때 새로 더한 줄을
정규식으로 검사하는 CLI다. `ratchet check --staged`는 enforce 규칙에 걸린 줄이 있으면 exit 1로 끝난다.

사용자의 결정(`docs/decisions.md` "ratchet 규칙은 코드 규칙은 저장소에, 명령 금지는 개인 설정에 둔다
(2026-12-04)"): 코드 규칙은 `AGENTS.md`의 rule 블록으로 커밋한다. 그래야 실행자가 일하는 별도 worktree에도
규칙이 따라간다. 셸 명령 금지는 개인 설정 `.ratchet/checks.yaml`(전역 gitignore)에 둔다. 이 계획은 앞의 것만
한다.

## Current state

- `AGENTS.md`(72줄, `CLAUDE.md`는 이것의 심볼릭 링크)의 절: `# Using Vite+…`, `## Review Checklist`,
  `## Project Structure`, `## common Rules`(41행), `## ttsc-graph와 CodeGraph로 코드 탐색하기`(48행),
  `## Effect 지침`(61행), `## Info`(70행).
- `.vite-hooks/pre-commit`(추적되는 파일)의 내용은 한 줄이다:

  ```sh
  vp staged
  ```

  `.vite-hooks/_/h`가 이 파일을 `sh -e`로 실행한다. 그래서 한 줄이 실패하면 hook 전체가 실패한다.

- 저장소의 TypeScript에는 지금 `@ts-expect-error`, `eslint-disable`, `oxlint-disable`이 하나도 없다.
  `let`, `while`, `throw`, `switch`는 몇십 곳 있다. 규칙은 새로 더한 줄만 보므로 그것들은 걸리지 않는다.
- 검토자가 아래 rule 블록 전체를 빈 저장소에서 시험했다: `ratchet test`가 여덟 규칙의 예시를 모두
  통과시켰고, 각 위반 줄을 stage하면 `ratchet check --staged`가 그 줄을 찾고 exit 1로 끝났다. `lint/` 아래
  파일은 걸리지 않았다.

## 정한 것 (바꾸지 않는다)

- 규칙 블록의 내용(아래 Step 1의 텍스트)을 그대로 쓴다. 정규식, `in`, `except`, 예시를 고치지 않는다.
  ratchet이 거절하면 STOP이다.
- `no-unknown-type`만 `warn`이다. 경계에서 `unknown`이 맞는 경우가 있어서다. 나머지는 `enforce`다.
- ratchet이 없는 기계에서도 커밋은 막히지 않아야 한다(`command -v ratchet`으로 감싼다).

## 이 저장소의 규칙 (지킨다)

- 줄바꿈만 바꾸는 편집을 하지 않는다. `AGENTS.md`의 다른 절을 고치지 않는다.
- 문서는 한국어 평서문. 새로 만든 말을 쓰지 않는다.
- commit 메시지는 한국어 conventional commit이다. 끝에 다음 줄을 붙인다:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- push하지 않는다. merge하지 않는다.

## Steps

### Step 1: `AGENTS.md`에 규칙 절을 넣는다

`## common Rules` 절의 마지막 항목 다음, `## ttsc-graph와 CodeGraph로 코드 탐색하기` 앞에 아래 텍스트를 그대로
넣는다(앞뒤에 빈 줄 하나씩).

````markdown
## 코드 규칙 (ratchet)

아래 rule 블록은 커밋할 때 새로 더한 줄만 검사한다(`.vite-hooks/pre-commit`의 `ratchet check --staged`). 이미 있던 줄은 검사하지 않는다. 규칙의 이유는 [docs/decisions.md](docs/decisions.md)에 있다.

```rule
id: no-let
when: commit
level: enforce
pattern: (^|[;({]\s*)(export\s+)?let\s+[\w{\[]
in: **/*.ts, **/*.tsx
except: **/node_modules/**, **/fixtures/**, lint/**, .repos/**, **/*.d.ts
say: `let` 대신 `const`와 삼항이나 `Option`을 쓰고, 바뀌는 공유 상태는 `Ref`에 둔다.
fix: Rewrite with const (ternary or Option); keep mutable shared state in a Ref.
ok: const total = items.length
ok: // let the caller decide
bad: let total = 0
bad: for (let i = 0; i < n; i++) {
```

```rule
id: no-while
when: commit
level: enforce
pattern: \bwhile\s*\(
in: **/*.ts, **/*.tsx
except: **/node_modules/**, **/fixtures/**, lint/**, .repos/**, **/*.d.ts
say: 반복은 `Stream`이나 Effect의 반복 조합자로 쓴다.
fix: Use Stream, Effect.repeat, or Effect.iterate instead of while.
ok: yield* Effect.repeat(step, schedule)
bad: while (queue.length > 0) {
bad: } while (next)
```

```rule
id: no-throw
when: commit
level: enforce
pattern: (^|[;{]|=>)\s*throw\s
in: **/*.ts, **/*.tsx
except: **/node_modules/**, **/fixtures/**, lint/**, .repos/**, **/*.d.ts
say: 실패는 타입 있는 오류로 `Effect.fail`에 담는다.
fix: Fail with a tagged error (Effect.fail or yield* error) instead of throw.
ok: return yield* new NotFound({ id })
ok: // this call does not throw an error
bad: throw new Error("boom")
bad: if (x) { throw err }
```

```rule
id: no-switch
when: commit
level: enforce
pattern: \bswitch\s*\(
in: **/*.ts, **/*.tsx
except: **/node_modules/**, **/fixtures/**, lint/**, .repos/**, **/*.d.ts
say: 값과 유니온의 분기는 `Match`로 쓴다.
fix: Use Match.value(x).pipe(Match.when(...), Match.orElse(...)) or Match.exhaustive.
ok: Match.value(kind).pipe(Match.when("a", onA), Match.orElse(onOther))
bad: switch (kind) {
```

```rule
id: no-key-in-check
when: commit
level: enforce
pattern: ["'][\w$]+["']\s+in\s+[\w$]
in: **/*.ts, **/*.tsx
except: **/node_modules/**, **/fixtures/**, lint/**, .repos/**, **/*.d.ts
say: `"key" in obj` 대신 태그 유니온의 guard나 `Schema.is`로 좁힌다.
fix: Narrow with the union's guards, Match, or Schema.is instead of an in check.
ok: const ok = Schema.is(Kind)(value)
bad: if ("error" in result) {
```

```rule
id: no-unknown-type
when: commit
level: warn
pattern: (:\s*unknown\b|<unknown>|\bas\s+unknown\b)
in: **/*.ts, **/*.tsx
except: **/node_modules/**, **/fixtures/**, lint/**, .repos/**, **/*.d.ts
say: 라이브러리가 내보내는 타입을 먼저 찾고, JSON 트리에는 `JsonValue`를 쓴다.
fix: Use the library's exported type or JsonValue instead of unknown.
ok: const tree: JsonValue = parsed
bad: const tree: unknown = parsed
```

```rule
id: no-lint-suppressions
when: commit
level: enforce
pattern: (@ts-ignore|@ts-nocheck|@ts-expect-error|eslint-disable|oxlint-disable)
in: **/*.ts, **/*.tsx, **/*.js, **/*.mjs
except: **/node_modules/**, **/fixtures/**, lint/**, .repos/**
say: lint와 타입 오류는 주석으로 끄지 않고 코드를 다시 써서 통과시킨다.
fix: Remove the suppression comment and fix the lint or type error directly; ask if a rewrite seems impossible.
ok: const x: number = 1
bad: // eslint-disable-next-line allocation/no-accumulator-copy
bad: // @ts-expect-error
```

```rule
id: no-nanoid
when: commit
level: enforce
pattern: from\s+["']nanoid
in: **/*.ts, **/*.tsx
except: **/node_modules/**, **/fixtures/**, lint/**, .repos/**
say: 새 id는 `effect/crypto`의 `SecureRandom` 서비스로 만든다.
fix: Use SecureRandom.SecureRandom (random.uuidV7()) from effect/crypto.
ok: import { SecureRandom } from "effect/crypto"
bad: import { nanoid } from "nanoid"
```
````

(바깥의 네 개짜리 backtick 울타리는 이 계획 문서의 것이다. `AGENTS.md`에는 `## 코드 규칙 (ratchet)`부터 마지막
` ``` `까지만 넣는다.)

**Verify**:

```sh
ratchet test --color never 2>&1 | grep -E "no-let|no-while|no-throw|no-switch|no-key-in-check|no-unknown-type|no-lint-suppressions|no-nanoid"
# 기대: 여덟 줄이 모두 "ok"로 시작한다.
ratchet test --color never 2>&1 | tail -1
# 기대: "… 0 failed …"
ratchet lint AGENTS.md --color never 2>&1 | grep -c "error\["
# 기대: 0
```

`vp check --fix`(커밋 hook)가 rule 블록 안의 줄을 바꾸면, 바뀐 뒤에도 위 Verify가 통과하는지 커밋 뒤에 다시
돌린다. 통과하지 않으면 STOP이다.

**Commit**: `docs: 코드 규칙을 ratchet rule 블록으로 AGENTS.md에 둔다`

### Step 2: 커밋 hook에서 ratchet 검사를 돌린다

`.vite-hooks/pre-commit`을 다음 두 줄로 만든다(첫 줄은 그대로):

```sh
vp staged
if command -v ratchet >/dev/null 2>&1; then ratchet check --staged --color never; fi
```

**Verify** (worktree에서, 추적되지 않는 시험 파일로. 끝나면 반드시 지운다):

```sh
printf 'export const ratchetProbe = (kind: string): number => {\n  switch (kind) {\n    case "a":\n      return 1\n    default:\n      return 0\n  }\n}\n' > packages/memory-agent/src/ratchet-probe.ts
git add packages/memory-agent/src/ratchet-probe.ts
ratchet check --staged --color never; echo "exit=$?"
# 기대: no-switch 한 줄, exit=1
git commit -m "probe" -- packages/memory-agent/src/ratchet-probe.ts; echo "exit=$?"
# 기대: 커밋이 거절되고 출력에 no-switch가 보인다. exit가 0이 아니다.
git reset -q -- packages/memory-agent/src/ratchet-probe.ts && rm packages/memory-agent/src/ratchet-probe.ts
git status --short   # 기대: 시험 파일이 없다
```

커밋이 ratchet이 아닌 다른 이유(`vp staged`의 lint 등)로 거절되면, 그 출력을 보고에 적고 `ratchet check
--staged`의 결과만으로 넘어간다. 시험 커밋이 만들어져 버렸으면 `git reset --soft HEAD~1`로 되돌리고 보고한다.
`command -v ratchet`이 아무것도 내지 않으면(이 worktree의 PATH에 ratchet이 없으면) STOP이다.

**Commit**: `chore: 커밋 hook에서 ratchet 코드 규칙을 검사한다`

### Step 3: 결정 기록

`docs/decisions.md`의 "ratchet 규칙은 코드 규칙은 저장소에, 명령 금지는 개인 설정에 둔다 (2026-12-04)" 항목
끝에 한 항목을 더한다: 코드 규칙 여덟 개(id를 나열)를 `AGENTS.md`의 `## 코드 규칙 (ratchet)`에 두었고,
`.vite-hooks/pre-commit`이 `vp staged` 다음에 `ratchet check --staged`를 돌린다. ratchet이 없는 기계에서는
건너뛴다. 이미 있던 줄은 검사하지 않는다. `no-unknown-type`만 경고다(계획 052).

**Commit**: `docs: ratchet 코드 규칙을 들인 것을 기록한다`

## Scope

- **In**: `AGENTS.md`(새 절 하나), `.vite-hooks/pre-commit`, `docs/decisions.md`(위 항목).
- **Out**: `.ratchet/`(개인 설정, 커밋하지 않는다), `.claude/`, `.codex/`, `vite.config.ts`, 소스 코드,
  `plans/**`. 이미 있는 `let`/`throw`/`switch`를 고치지 않는다.

## Done criteria

- Step 1의 Verify가 기대대로 나온다.
- Step 2의 Verify에서 `ratchet check --staged`가 시험 파일의 `switch`를 찾고 exit 1로 끝난다. 시험 파일이
  남아 있지 않다.
- `ratchet check --base 005f1d0c --head HEAD --color never; echo $?`가 `0`을 낸다(이 계획의 커밋은 TS 줄을
  더하지 않는다).
- commit은 셋이다.

## STOP conditions

- `ratchet test`가 여덟 규칙 가운데 하나라도 거절하거나 실패한다.
- `vp check --fix`가 rule 블록을 바꿔 Verify가 깨진다.
- worktree의 PATH에 `ratchet`이 없다.
- `AGENTS.md`에 이미 ratchet rule 블록이 있다.

## Report back

commit hash, 각 Verify의 출력(요약), 계획과 달리 한 것, Step 2의 시험 커밋이 어떻게 거절됐는지(ratchet인지 다른
검사인지), 확인하지 못한 것.

## Maintenance

- 규칙을 더하거나 고칠 때는 `ok:`와 `bad:` 예시를 함께 고치고 `ratchet test`를 돌린다.
- 오탐이 잦은 규칙은 `level: warn`으로 내리고 그 이유를 `docs/decisions.md`에 적는다.
- 뒤의 계획(053~)은 완료 조건에 `ratchet check --base <계획의 base> --head HEAD`가 exit 0인 것을 넣는다.
