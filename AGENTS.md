<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Imports

Import `defineConfig` from `vite-plus` in `vite.config.ts`. Import test APIs from `vite-plus/test`, for example `import { describe, expect, it } from 'vite-plus/test'`, not from `vitest`. A single `vite-plus` install provides them.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->

## Project Structure

- apps의 agent는 엔진 실행 파일로, 로딩과 HTTP API(`/api/*`), MCP 창구(`/mcp`), 문제 제보 페이지(`/report`)를 담당한다. 대화·보드·설정 화면은 이 저장소가 아니라 Context Agent 앱에 있다.
- packages의 memory-agent는 에이전트 로직을, turbovec은 벡터 인덱스와 lexical 색인의 네이티브 애드온을, native-io는 Node와 Effect에 없는 네이티브 파일 복사를 담당한다.
- tools에는 개발 도구를 둔다.
- lint에는 이 저장소의 커스텀 Oxlint 규칙을 둔다. 그중 anti-slop은 가져온 코드라 lint·fmt 대상에서 빠진다.
- 래포지토리에서는 typescript 를 무조건 사용해야한다.

## common Rules

- 테스트를 추가할때 명확히 필요한 부분만 테스트를 만들것
- 하위호환성의 기준점은 github 릴리즈 기준으로만 잡기
- 문서에는 코드만 읽어서는 틀리기 쉬운 것, 곧 현재 동작을 바꿀 때 함께 알아야 하는 제약과 버린 대안의 이유만 남긴다. 한 구현의 제약은 코드 주석에, 한 모듈의 제약은 그 폴더의 README에, 여러 모듈이 공유하는 결정은 [docs/decisions.md](docs/decisions.md)에 둔다.
- 기존 결정을 바꾸면 이전 설명을 교체한다. 바뀐 경위나 작업 기록을 덧붙이지 않는다. 계획서, 조사 보고서, 측정 원자료는 커밋하지 않는다.
- 도메인·위키·실행 표준 어휘와 모호한 `settle*` 금지 기준은 [docs/vocabulary.md](docs/vocabulary.md)와 `lint/wording/policy.ts`를 따른다.
- 미사용 파일·의존성·내부 export는 `vp run knip:check`로 검사한다(`ready`에 포함됨).
- 타입으로 확인되지않는 테스트만 만들어야하며, 타입으로 확인이 되는경우 과감히 지워야함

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
level: enforce
pattern: (:\s*unknown(?:[^\w.-]|$)|<unknown>|\bas\s+unknown\b)
in: **/*.ts, **/*.tsx
except: **/node_modules/**, **/fixtures/**, lint/**, .repos/**, **/*.d.ts
say: 라이브러리가 내보내는 타입을 먼저 찾고, JSON 트리에는 `JsonValue`를 쓴다.
fix: Use the library's exported type or JsonValue instead of unknown.
ok: const tree: JsonValue = parsed
ok: const prompt = "golden:unknown-tool"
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

## CodeGraph로 코드 탐색하기

코드의 위치·구조·호출 관계를 찾거나 고칠 코드를 읽을 때는 텍스트 검색(`search_files`, `rg`, `grep`, `find`)이나 파일 직접 읽기(`read_file`)보다 CodeGraph를 먼저 사용하시오. 이 엔진(context-agent)에서는 `mcp_codegraph__codegraph_explore`라는 이름으로 보인다.

- 저장소 루트에 `.codegraph/`가 있으면 CodeGraph의 `codegraph_explore`를 사용하시오. `query`에는 질문, 심볼 이름 또는 파일 경로를 넣으시오. 예: `codegraph_explore({ query: "workingFolderInstructions" })`, `codegraph_explore({ query: "packages/memory-agent/src/agent/project-instructions.ts" })`. 다른 저장소를 탐색할 때는 `projectPath`에 그 저장소의 절대 경로를 지정하시오.
- 질의 요령:
  - 질의에는 심볼 이름이나 파일 경로를 넣으시오. `server`, `runtime`, `instructions`처럼 여러 파일에 흔한 낱말은 관계없는 파일을 끌어오므로 빼시오.
  - 도구 이름(`run_command`), API 경로, SQL 컬럼처럼 코드에 문자열로만 나오는 이름에서 시작할 때는 텍스트 검색으로 그 문자열을 다루는 심볼(예: `run_command` → `runCommand`)을 먼저 찾고, 그 심볼로 그래프에 질의하시오.
  - 결과에 찾던 심볼이 없으면 텍스트 검색으로 넘어가기 전에, 결과에 나온 이름으로 좁혀 한 번 더 질의하시오.
  - `run_code`로 호출을 묶을 때도 도구는 같은 기준으로 고르시오. 묶는다는 이유로 그래프 질의를 텍스트 검색으로 바꾸지 마시오.
- 받은 소스·노드·엣지·시그니처를 확인하려고 같은 파일을 다시 읽거나 텍스트 검색하지 마시오. 필요한 내용이 빠졌으면 더 구체적인 심볼이나 파일 경로로 다시 질의하시오.
- 문서·설정·일반 텍스트처럼 TypeScript 밖의 내용, 정확한 문자열 검색, CodeGraph가 재색인 대기 경고를 표시한 파일은 직접 읽거나 `search_files`·`rg`로 찾으시오.

## Effect 지침

이 패키지의 에이전트 백엔드 구현·수리·리팩터링에 Effect다운 설계와 코드 스타일을 적용한다.
아래 의존성 문서 읽기 지침은 이 패키지에서 Effect 코드를 작성하거나 변경할 때 적용한다.

Effect 가이드문서: 설치된 `node_modules/effect/AGENTS.md` or https://raw.githubusercontent.com/Effect-TS/effect/refs/heads/main/.agents/AGENTS.md

항상 코드를 짤경우 effect standard way 에 일치하도록 코드를 작성한다.

## Info

- ~/.context-generactive-agent/agent.db 가 sqlite 파일 db위치입니다
