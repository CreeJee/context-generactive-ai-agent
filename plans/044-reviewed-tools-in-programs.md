# Plan 044: 프로그램(`run_code`)이 검토 대상 도구를 부를 수 있고, 그 프로그램의 코드를 돌기 전에 검토한다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> `apps/agent/app/.server`는 점으로 시작하는 폴더다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat c792d2de..HEAD -- packages/memory-agent/src/tools/code.ts packages/memory-agent/src/tools/run-tool.ts packages/memory-agent/src/tools/definitions.ts packages/memory-agent/src/code packages/memory-agent/src/permissions packages/memory-agent/src/loop/run.ts packages/memory-agent/src/agent/chat.ts packages/memory-agent/src/subagents/subagents.ts apps/agent/app/entry/chat/approval.tsx`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다. 공백과 몇 줄의 번호
> 차이는 다른 것으로 보지 않는다.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED (검토 없이 돌던 길에 검토 대상 도구가 새로 열린다. 검사가 틀리면 검토받지 않은 값이 실행된다)
- **Depends on**: 없음 (계획 041까지 `main`에 있다). 계획 042가 이 계획에 기댄다. 계획 043(`ToolFailed`)은
  이미 `main`에 있다: loop·권한 리뷰·하위 작업 relay의 거절이 `CallResult.Refused({ failure })`이고 모델은
  `{error, cause, detail}`을 읽는다. 프로그램 안의 호출이 실패하는 길(`ProgramCallFailed`)은 043이 바꾸지 않았다
- **Category**: feature (권한: 프로그램 안의 호출도 검토를 거친다)
- **Planned at**: commit `e610c33f`, 2026-11-28. 계획 043이 merge된 뒤 `c792d2de`에서 발췌와 줄 번호를 다시 맞췄다

## 고친 것 (2026-11-28, 실행 중에 찾았다. 아래 본문과 다르면 이 절이 이긴다)

실행자가 Step 2에서 찾았다: 본문의 `writtenStrings`는 문자열 literal만 세는데 `stringsIn`은 인자의 key도
검사한다. 그래서 `external_write_outside_file({ text: "hi" })`의 key `text`(식별자)가 "적히지 않은 것"이 되어
검토 대상 도구의 호출이 거의 모두 거절된다. Step 2-4의 2번(돈다)과 8번(만든 key는 거절)이 함께 설 수 없었다.

사용자의 규칙("사전에 읽을 수 없는 값은 거절")에서 따라 나오는 답이다: object literal에 속성 이름으로 적힌
key는 검토자가 코드에서 읽는 글이다. 그래서 key와 값을 따로 견준다.

- **값**: 지금처럼 escape가 없는 문자열 literal과 `${}` 없는 template literal만 적힌 것이다.
- **key**: object literal(`ObjectExpression`)의 속성 중 `computed`가 아닌 것의 이름이 적힌 것이다.
  `{ text: … }`, 줄여 쓴 `{ text }`, method·getter의 이름이 든다. 따옴표로 쓴 key(`{ "text": … }`)는 문자열
  literal이라 이미 든다. `{ [k]: … }`의 key는 그 값이 문자열 literal로 적혀 있을 때만 지난다. 숫자 key는 지나지
  않는다.
- 식별자 key의 이름은 값으로는 지나지 않는다(`{ text: 1 }`이 있다고 값 `"text"`가 지나지 않는다).
- 구조 분해(`const { text } = x`), class의 member 이름, 다른 자리의 식별자는 key로 세지 않는다. 그래서 token이
  아니라 구문 tree로 읽는다: `acorn`의 `parse`가 준 tree를 `acorn-walk`의 `simple`로 돈다
  (`ObjectExpression`, `Literal`, `TemplateLiteral`). `acorn-walk`를 catalog와
  `packages/memory-agent/package.json`에 더한다(In scope). 문자열 literal도 같은 tree에서 읽는다: `Literal`의
  `value`가 string이고 `raw`의 따옴표 사이 글이 `value`와 같을 때, `TemplateLiteral`의 `expressions`가 비었고
  `quasis[0].value.cooked`가 `raw`와 같을 때. token의 `value`가 type에 없던 문제도 이것으로 사라진다.
- `src/code/written-strings.ts`는 둘을 낸다: `writtenStrings(code)`(값)와 `writtenKeys(code)`(식별자 key의 이름.
  문자열 literal은 여기에 넣지 않고 견줄 때 값의 집합과 합친다). 이름과 모양은 실행자가 정해도 된다. 한 번의
  parse로 둘을 내는 함수 하나여도 된다.
- `reviewedArguments`는 인자의 문자열 값을 값의 집합과, object의 key를 (key의 집합 ∪ 값의 집합)과 견준다.
- 테스트: `tests/written-strings.test.ts`에 key의 경우(이름·줄여 쓴 것·따옴표·computed·구조 분해는 세지
  않음·식별자 key의 이름이 값으로 지나지 않음)를 더한다. `tests/code-tool.test.ts`의 2번과 8번은 본문대로 둘 다
  선다. 9번째로 "key로만 적힌 이름을 값으로 쓰면 거절"을 더한다.
- Step 1의 commit은 이미 있다. 이 고침은 새 commit 하나로 Step 2의 commit 앞에 둔다:
  `fix(code): 프로그램의 코드에 적힌 key를 구문 tree에서 읽는다`.
- STOP: `acorn-walk`의 type으로 `any`·`unknown` 없이 쓸 수 없으면 멈추고 보고한다.

## 고친 것 2 (2026-11-28, 검토 뒤에 사용자가 정했다. 본문·"고친 것"과 다르면 이 절이 이긴다)

사용자가 정했다: 파서를 `acorn`에서 `oxc-parser`로 바꾼다. 이유는 오류를 throw가 아니라 값(`errors`)으로 주는
것이 이 프로젝트의 typed error 기조에 맞아서다. 속도는 이유가 아니다(3KB 프로그램에서 acorn 0.09ms,
oxc-parser 0.18ms). 무엇을 "적힌 것"으로 세는지는 그대로다. branch `t3/reviewed-tools-in-programs`의
`d59c64d7` 위에 commit 하나를 더한다: `refactor(code): 프로그램의 코드를 oxc-parser로 읽는다`.

- **의존성**: catalog와 `packages/memory-agent/package.json`에서 `acorn`·`acorn-walk`를 빼고 `oxc-parser`를
  더한다. 버전은 lockfile에 이미 있는 `0.148.0`이다(다른 버전을 새로 받지 않는다).
- **불러오기**: `oxc-parser`는 플랫폼별 native addon이라 정적 import하지 않는다.
  `packages/memory-agent/src/runtime/resources.ts`의 `RuntimePackages`에 `"oxc-parser"`를 더하고
  `requireRuntime("oxc-parser")`로 부른다(`sharp`·`@napi-rs/keyring`이 본보기). 그 패키지를 밖에 두는 설정
  (앱 서버 build의 external. `sharp`가 적힌 자리를 `rg --hidden`으로 찾는다)과 실행 파일 묶기
  (`apps/agent/scripts/package.ts`의 runtime 패키지 목록과 `verifyNativeFiles`의 검사 한 줄:
  `@oxc-parser` 아래에 `.node`가 있는가)에 더한다. 이 파일들이 In scope에 든다. 관련 README(`runtime/README.md`,
  `packages/memory-agent/README.md:51`의 native 패키지 목록)도 고친다.
- **읽기**: `parseSync("program.js", text, { sourceType: "script" })`로 sucrase가 낸 글을 읽는다(TS를 직접 읽지
  않는다: 도는 글을 읽어야 한다). **`errors`가 하나라도 있으면 아무것도 적히지 않은 것이다**(oxc는 오류가
  있어도 일부 tree를 준다. 그 tree를 쓰면 안 된다). tree는 `oxc-parser`의 `Visitor`로 돈다
  (`Literal`·`TemplateLiteral`·`ObjectExpression`. node의 모양은 ESTree라 지금의 검사를 그대로 옮긴다).
  type은 `oxc-parser`가 내보낸 것을 쓴다(`any`·`unknown` 없이).
- **Effect**: `requireRuntime`이 Effect라 `writtenIn`도 Effect가 된다. 실패는 tagged error 둘로 가른다(이름은
  실행자가 정한다): 파서를 불러오지 못함, 코드를 읽지 못함(sucrase의 throw와 oxc의 `errors`).
  - `run_code`는 `named(code)`가 비어 있으면 코드를 parse하지 않는다(파서가 필요 없다. 그런 프로그램은 파서가
    없는 기계에서도 지금처럼 돈다).
  - 검토 대상 도구의 이름을 적은 프로그램에서 파서를 불러오지 못하면 `run_code`가 돌지 않고 `ToolFailed`로
    실패한다(code는 실행자가 정한다. 예: `code_reader_unavailable`). 조용히 "아무것도 적히지 않음"으로 두지
    않는다: 모델이 `not_reviewed`를 보고 값을 고쳐 다시 시도하게 되기 때문이다.
  - 코드를 읽지 못한 것(문법 오류)은 지금처럼 "아무것도 적히지 않음"이다. 프로그램은 어차피 sandbox에서
    문법 오류로 끝난다.
  - ts 스킬(`codeSkills`)은 파서를 부르지 않는다(지금처럼 빈 `Written`).
- **테스트**: `tests/written-strings.test.ts`의 경우는 모두 그대로 서야 한다(Effect로 바뀐 만큼만 고친다).
  더한다: 문법이 틀린 코드는 아무것도 적히지 않음(oxc가 일부 tree를 주는 코드로. 예: `return await x({ a: );`).
  그 밖의 테스트(`code-tool`, `program-review`)는 뜻을 바꾸지 않는다.
- **문서**: `src/code/README.md`, `tools/README.md`, `docs/decisions.md`의 044 항목에서 acorn·acorn-walk를
  oxc-parser로 고치고, 결정 항목에 "파서: 오류를 값으로 주는 oxc-parser. runtime 패키지로 부른다"를 적는다.
- **검사**: 두 typecheck, 루트 `vp lint`, 고른 테스트(`tests/written-strings.test.ts tests/code-tool.test.ts
  tests/code-skills.test.ts tests/code-sandbox.test.ts tests/permission tests/tool-effects.test.ts`),
  `tests/golden` 뒤 `tests/model/requests.test.ts`. `rg -n "acorn" packages apps pnpm-workspace.yaml -g
  '!node_modules'`가 아무것도 찍지 않는다(lockfile에는 다른 패키지의 것으로 남을 수 있다). 실행 파일 묶기
  (`package.ts`)는 돌리지 않는다. 대신 그 script의 typecheck가 지나는지 본다.
- **STOP**: `oxc-parser`의 type으로 `any`·`unknown` 없이 쓸 수 없을 때. `requireRuntime("oxc-parser")`가
  checkout에서 addon을 찾지 못할 때. 앱 서버 build의 external 설정이 어디인지 찾지 못할 때.

## Why this matters

모델은 `run_code` 도구로 TypeScript 프로그램을 돌린다. 프로그램은 그 run의 도구를 `external_<도구 이름>(input)`
함수로 부른다. 모델이 도구를 직접 부를 때는 loop의 문(승인과 권한 검토)을 지나지만, 프로그램 안의 호출은
도구의 handler를 바로 부른다. 그래서 지금은 **검토 대상 도구를 프로그램에서 아예 뺀다**(`ask`·`auto` 모드).

그 결과 둘이 어긋난다.

- 직접 부르면 묻지 않는 호출(읽기 전용 `run_command`)도 프로그램에서는 못 부른다.
- 계획 042가 `notify_session`의 `wake`를 검토 대상으로 만들면, 승인이 필요 없는 "다음 run에 남기기"까지
  프로그램에서 사라진다.

사용자가 정했다(2026-11-28).

- "난 그것보다 에초에 검토거칠때 코드모드의 경우 돌릴코드를 검토시키면되는거아닌가싶었는데": 프로그램은
  돌기 전에 **코드를 검토**한다.
- "논리적으로 알수없거나 사전에읽을수없는 값을 실행하는건 기본적으로 거절로 둘까해": 검토한 코드에서 읽을 수
  없던 값으로 검토 대상 도구를 부르면 그 호출을 **거절**한다. 다시 검토하지 않는다.
- (2026-11-18) "기본적으로 머든들어갈수있다의 가능성은 차단하는게 맞고".

## 설계 (이 계획이 정한 것)

말 정리. **검토 대상 도구** = 이 run에서 묻는 도구. `needsApproval`이 `true`인 도구(`ask` 모드의
`save_code_skill`, `run_command`, `write_outside_file`, `delete_outside_file`)와, 문이 이름으로 잡는 도구
(`auto` 모드의 그 넷과 MCP 도구). `full` 모드에는 없다.

1. **이름을 쓴 프로그램만 그 도구를 받는다.** 코드에 `external_<이름>` 글자가 있는 검토 대상 도구만 프로그램에
   함수로 준다. 글자가 없는 도구는 함수가 없다(이름을 문자열로 조합해 부를 수 없다). 검토 대상이 아닌 도구는
   지금처럼 늘 준다.
2. **검토 대상 도구의 이름을 쓴 프로그램은 돌기 전에 문을 지난다.** `run_code`가 `plan`을 가진다. 이름을
   쓰지 않은 코드는 `Ungated`(지금처럼 바로 돈다), 쓴 코드는 `AsGiven`이다.
   - `ask`: `run_code`가 `needsApproval`을 가져, 사용자가 승인 카드에서 코드를 보고 답한다.
   - `auto`: `run_code`가 문이 잡는 이름에 들어, 검토 모델이 코드를 읽고 판단한다(모르면 사용자에게 묻는다).
   - `full`: 검토 대상 도구가 없으므로 늘 `Ungated`다.
   - 하위 agent(카드 agent 포함): `needsApproval` 없이, 부모에게 넘기는 문(`relayDecision`)이 판단한다.
3. **도는 중에는 값으로 가른다.** 프로그램이 검토 대상 도구를 부르면 그 도구의 `plan`을 본다.
   - `Ungated`(읽기 전용 명령, 프로젝트 안에 떨어지는 쓰기): 바로 돈다. 직접 부를 때도 묻지 않는 호출이다.
   - 그 밖(`AsGiven`, `Rewritten`, `plan` 없음): 프로그램이 넘긴 인자의 **모든 문자열(object의 key 포함)이
     코드에 문자열 literal로 적혀 있어야** 돈다. 하나라도 아니면 그 호출만 실패한다(`not_reviewed: …`).
     프로그램은 계속 돈다.
4. **코드에 적힌 문자열**은 parser로 읽는다: 따옴표 문자열 literal의 값과, `${}`가 없는 template literal의 값.
   **escape가 없는 literal만 센다**(따옴표 사이의 글자가 값과 같아야 한다). `"\x72m"`처럼 읽는 사람이 값을 볼 수
   없는 literal을 막는다. 줄바꿈이 든 값은 template literal에 실제 줄바꿈으로 쓴다. 주석과 type 자리의 글자,
   이어 붙인 문자열, `JSON.parse`한 글 안의 값은 적힌 것이 아니다. 숫자·boolean·null은 검사하지 않는다.
5. **ts 스킬(`run_skill`)은 바꾸지 않는다.** 저장된 프로그램은 지금처럼 검토 대상 도구를 받지 못한다. 저장할
   때의 검토와 승인 카드가 "승인이 필요한 도구는 부르지 못합니다"를 전제로 이뤄졌기 때문이다.
6. **`save_code_skill`은 검토 대상인 run의 프로그램에 주지 않는다**(지금과 같다). 저장은 뒤의 실행을 다시 묻지
   않게 하는 승인이라, 그 뜻과 network 목록을 보이는 제 카드에서만 받는다. `full` 모드는 지금처럼 부른다.

### 계획이 정한 기본값 (보고에 그대로 옮긴다. 사용자가 바꿀 수 있다)

- 검토 대상 도구의 이름을 쓴 프로그램은 그 호출이 읽기 전용뿐이어도 돌기 전에 검토를 받는다. 코드만 보고는
  호출이 읽기 전용인지 알 수 없어서다.
- 문자열만 검사한다. 숫자·boolean·null은 실행 중에 만든 값도 지난다.
- escape가 든 문자열 literal(`"a\nb"`, `'it\'s'`)은 적힌 것으로 세지 않는다.
- `save_code_skill`은 프로그램에서 계속 못 부른다(`ask`·`auto`).
- 검토 모델은 코드의 모든 문자열 literal을 "검토 대상 호출 어디에든 들어갈 수 있는 값"으로 보고 판단한다.
- ts 스킬은 이 계획 밖이다(뒤의 일로 `plans/README.md`에 적는다).
- 새 의존성 `acorn`(JavaScript parser, 의존성 없음)을 쓴다. 저장소에 literal을 읽을 parser가 없다(`sucrase`는
  token을 내보내지 않는다).

## Current state

발췌는 commit `e610c33f`에서 읽었고, 계획 043이 merge된 `c792d2de`에서 줄 번호를 다시 맞췄다.

### 프로그램이 부를 수 있는 도구 (`packages/memory-agent/src/tools/code.ts`)

`44-92`: `programCallable` 표가 내장 도구마다 프로그램이 부를 수 있는지 적는다(`run_code: false`,
`run_command: true`, `save_code_skill: true`, `write_outside_file: true`, `delete_outside_file: true`,
`notify_session: true`). `94-96`의 `notCallable`은 `false`인 이름의 집합이다.

`101-111`: 모델이 읽는 `run_code`의 설명.

```ts
const describe = (names: readonly string[]) =>
  [
    "Run a TypeScript program that calls your tools, for work that takes many calls of the tools you would pick anyway: loop over items, run calls at once with Promise.all, keep only what matters and return that.",
    "The code is the body of an async function: use await, and return a JSON value.",
    "Call a tool as `await external_<tool name>(input)` with the input that tool takes; it returns the tool's result, and a failed call throws an Error with the tool's message.",
    "console.log lines come back with the result. The program reaches nothing else: no files, network, processes, imports or timers.",
    "Tools that ask before they run are not available here; call those yourself.",
    names.length === 0
      ? "No tool can be called from a program in this run."
      : `Available: ${names.map((name) => `external_${name}`).join(", ")}.`,
  ].join(" ");
```

`165-183`: 프로그램의 함수들. `prepare(args)`로 인자를 decode하고 바로 돌린다. `plan`도 문도 없다.

```ts
const programFunctions = (tools: ReadonlyArray<RunTool>, parent: string) => {
  const calls = MutableRef.make(0);
  const nextId = () => `${parent}#${MutableRef.incrementAndGet(calls)}`;
  return Object.fromEntries(
    tools.map(({ tool, prepare }): [string, ProgramFunction] => [
      tool.name,
      (args) =>
        Effect.flatMap(
          Effect.mapError(prepare(args), (error) =>
            ProgramCallFailed.make({ message: `invalid_input: ${error.message}` }),
          ),
          (run) =>
            Effect.mapError(run({ toolCallId: nextId() }), (failed) =>
              ProgramCallFailed.make({ message: failed.message }),
            ),
        ),
    ]),
  );
};
```

`209-226`과 `246-262`: 검토 대상 도구를 빼는 곳과 `run_code`.

```ts
const runCode = (names: readonly string[]) =>
  ({ name: "run_code", description: describe(names), parameters: RunCodeInput }) as const;

/** Whether a program may call the tool: it runs without asking here and does not steer the run. */
const programMayCall = ({ name, asks, asking }: { ... }) =>
  !asks &&
  !HashSet.has(asking, name) &&
  !HashSet.has(notCallable, name) &&
  identifierName.test(name);

    forRunTools: (tools: ReadonlyArray<RunTool>, asking: HashSet.HashSet<string>) => {
      const callable = tools.filter(({ tool }) =>
        programMayCall({ name: tool.name, asks: isTruthy(tool.needsApproval), asking }),
      );
      return {
        runCode: runTool({
          ...runCode(callable.map(({ tool }) => tool.name)),
          handler: ({ code, timeoutSeconds }, call) =>
            runProgram(
              code,
              null,
              secondsOf(timeoutSeconds, runCodeSeconds),
              programFunctions(callable, call.toolCallId),
            ),
        }),
```

`263-293`의 `codeSkills`는 ts 스킬을 같은 `callable`로 돌린다(`programFunctions(callable, call.toolCallId)`).

`forRunTools`를 부르는 곳은 셋이다(테스트 하나 포함).

- `packages/memory-agent/src/agent/chat.ts:2136-2146`:
  `codeTools.forRunTools([...], project.permissionMode === "full" ? HashSet.empty() : gated)`
- `packages/memory-agent/src/subagents/subagents.ts:677-680`:
  `codeTools.forRunTools(ownTools, binding.project.permissionMode === "full" ? HashSet.empty() : binding.gated)`
- `packages/memory-agent/tests/code-skills.test.ts:100`: `forRunTools([echo, sh], HashSet.empty())`
- (`tests/code-tool.test.ts`도 부른다. "테스트의 본보기"에 있다.)

`ProgramFunction`은 `(args: JsonValue) => Effect.Effect<unknown, ProgramCallFailed>`이고 `ProgramCallFailed`는
`{ message: string }`이다(`packages/memory-agent/src/code/sandbox.ts:22-28`). 등록하지 않은 이름을 부르면
sandbox가 `external_<name> is not available here.`로 답한다(`sandbox.ts:75`). 프로그램 안에서 함수는
`async function external_<name>(input)` 선언으로 생긴다(`src/code/worker.ts:84-90`). 선언하지 않은 이름은
`typeof`가 `"undefined"`다.

### 호출의 계획 (`packages/memory-agent/src/tools/run-tool.ts`)

```ts
export type CallPlan<P> = Data.TaggedEnum<{
  /** With the arguments as given, through the approval and the gates. */
  AsGiven: {};
  /** With `params`, which do only what a tool without approval does ..., so no approval or gate asks about it. */
  Ungated: { readonly params: P };
  /** With `params` in place of the given arguments; the approval and the gates see `params`. */
  Rewritten: { readonly params: P };
}>;

export interface RunTool {
  readonly tool: Tool.Any;
  readonly lazy: boolean;
  readonly prepare: (params: JsonValue) => Effect.Effect<PreparedCall, Schema.SchemaError>;
  /** How a call with these arguments runs; without it, every call runs as given. */
  readonly plan?: (params: JsonValue) => Effect.Effect<CallPlan<JsonValue>>;
}
```

`runTool({ name, description, parameters, needsApproval?, lazy?, plan?, handler })`가 `RunTool`을 만든다.
`RunTool.plan`은 실패하지 않는다(인자가 schema에 맞지 않으면 `AsGiven`을 준다, `run-tool.ts:141-156`).

`plan`을 가진 검토 대상 도구(`packages/memory-agent/src/tools/approved.ts:509-558`):

- `save_code_skill`: `Rewritten` 또는 `AsGiven`.
- `run_command`: `input.access === "read"`면 `Ungated({ params: input })`, 아니면 `AsGiven`.
- `write_outside_file`, `delete_outside_file`: `projectChange(project)`. 경로가 프로젝트 안이면 `Ungated`.
- 넷 다 `needsApproval`은 `approval === "static"`(`ask` 모드의 메인 채팅)일 때 `true`다.

### loop의 문 (`packages/memory-agent/src/loop/run.ts:648-742`)

모델이 부른 호출마다 `admission`이 돈다. 순서: 인자 decode → `tool.plan`으로 `planned`(`Ungated`면
`gated: false`) → `tool.tool.needsApproval === true && planned.gated && 승인 없음`이면 승인 대기 → 모든 hook의
`admit(scope, planned.call, planned.written, planned.gated)` → 실행. 프로그램 안의 호출은 이 길을 타지 않는다.

### 권한의 문 (`packages/memory-agent/src/permissions/gate.ts`, `agent/chat.ts:2024-2052`)

```ts
const askEveryCall = [...mcp.tools, ...delegation.tools].map(({ tool }) => tool.name);
const gated = HashSet.fromIterable([...gatedToolNames, ...askEveryCall]);
const gateBindings = Match.value(project.permissionMode).pipe(
  Match.when("auto", () => [
    { project, sessionId, selection, gated, decider: "classifier" } satisfies GateBinding,
  ]),
  Match.when("ask", () =>
    askEveryCall.length > 0
      ? [
          {
            project,
            sessionId,
            selection,
            gated: HashSet.fromIterable(askEveryCall),
            decider: "user",
          } satisfies GateBinding,
        ]
      : [],
  ),
  Match.when("full", () => []),
  Match.exhaustive,
);
```

`gate.ts:213-229`의 `admit`: `gated && HashSet.has(binding.gated, name)`일 때만 판단한다. `classifier`면
`classifier.classify({ project, sessionId, selection, toolName, argumentsJson })`의 답(`allow`/`ask`/`block`)을
기록하고 따른다.

`gatedToolNames`(`packages/memory-agent/src/tools/definitions.ts:261-270`):

```ts
/**
 * Names of the tools that never run without an approval, in either permission mode. A run_command
 * call that only looks (access "read") is the exception its call plan makes (`approved.ts`).
 */
export const gatedToolNames = HashSet.fromIterable([
  saveCodeSkillSpec.name,
  runCommandSpec.name,
  writeOutsideFileSpec.name,
  deleteOutsideFileSpec.name,
]);
```

쓰는 곳: `agent/chat.ts:2025`, `kanban/subagent-card-agent.ts:268`(카드 agent의 `binding.gated`),
`tests/tool-effects.test.ts:37`, `src/index.ts:534`(export). `tools/definitions.ts`는 브라우저도 읽는 모듈이라
서버 코드를 import하지 않는다.

하위 agent의 문(`packages/memory-agent/src/subagents/subagents.ts:576-582`):

```ts
return call.gated && HashSet.has(binding.gated, call.name)
  ? Match.value(binding.project.permissionMode).pipe(
      Match.when("full", () => Effect.succeedNone),
      Match.when("auto", () => reviewed),
      Match.orElse(() => askUser(i18n._(askEveryCallReason), "every_call")),
    )
  : Effect.succeedNone;
```

하위 agent는 화면이 없어 `needsApproval: true`인 도구를 받으면 답할 사람 없이 멈춘다. 그래서 하위 agent의
`run_code`에는 `needsApproval`을 주지 않는다.

### 검토 모델의 안내 (`packages/memory-agent/src/permissions/classifier.ts:18-40`)

`reviewInstructions`는 한 덩어리의 글이다. 이 계획이 글을 더할 자리는 아래 문단 바로 뒤다.

```
run_command runs its sh script once, exactly as written, in a sandbox that can change project files and reach only the hosts in network. Judge the script as it stands, and its hosts as you would a sh skill's. Only calls with access "write" reach you; a script with access "read" can change nothing and is not reviewed.
```

검토 모델은 `Tool: <이름>`과 `Arguments (JSON): <인자>`를 받는다(`classifier.ts:153-163`).

### 승인 카드 (`apps/agent/app/entry/chat/approval.tsx`)

`32-45`: `GatedCall` union(`save_code_skill`, `run_command`, `write_outside_file`, `delete_outside_file`,
`delegate_to_agent`, `mcp`, `unrecognized`). `47-52`: `Schema.decodeUnknownOption(Schema.fromJsonString(...))`
decoder들. `54-87`: `decodeCall(toolName, argumentsJson)`이 이름으로 가른다. `145-150`:

```ts
interface CallView {
  readonly title: MessageDescriptor;
  readonly modelReason: string | undefined;
  readonly icon: LucideIcon;
  readonly body: React.ReactNode;
}
```

`225-`의 `describe(call)`이 `Match.discriminatorsExhaustive("tool")`로 카드의 내용을 만든다. `run_command`의 것이
본보기다(`229-245`): 제목 `msg\`이 명령을 실행할까요?\``, `icon: TerminalIcon`, 본문은
`<pre className={\`max-h-60 ${codeBlock}\`}>`와 `text-muted-foreground`안내 한 줄.`CodeXmlIcon`은 이미 import돼
있다. 이 카드는 `needsApproval`의 승인과 권한 검토의 질문을 함께 그린다(`330`).

### 테스트의 본보기

- `packages/memory-agent/tests/code-tool.test.ts`: `CodeTools.forRunTools(tools, HashSet.make("write_outside_file"))`
  로 `run_code`를 만들고 `callTool([runCode], "run_code", { code })`로 돌린다. `callTool`
  (`tests/support/run-tools.ts`)은 `prepare`만 부른다(`plan`과 문을 타지 않는다). 지금의 테스트 하나는 이름이
  `"a program calls the run's tools, but none that ask or steer the run"`이고, `write_outside_file`(문이 잡는
  이름)과 `approve_me`(`needsApproval`)의 `typeof`가 `"undefined"`인지 본다.
- `packages/memory-agent/tests/code-sandbox.test.ts`: sandbox의 unit 테스트.
- `packages/memory-agent/tests/permission/auto-review.test.ts`: `auto` 모드. `setPermissionMode(project.id, "auto")`,
  `openPage(sessionId)`, `page.send(...)`, `page.pending()`, `PermissionReviews.latest(sessionId, callId)`.
  `testAgent({ testProvider: { responder: sessionScopedResponder } })`.
- 검토 모델의 답은 `tests/support/provider.ts:98-106`의 기본 responder가 정한다: 인자의 글에 `block-me`가 있으면
  `block`, `ask-me`가 있으면 `ask`, 아니면 `allow`.
- 모델에게 도구를 부르게 하기: 직접 쓴 responder가 사용자 글의 표시를 보고
  `{ toolCalls: [{ id, name: "run_code", arguments }] }`를 돌려주고 나머지는 `defaultTestResponder`(또는
  `sessionScopedResponder`)에 넘긴다. 본보기는 `tests/agents/async-subagents.test.ts:58-70`,
  `tests/support/chat-client.ts:43-61`. 도구의 결과가 온 뒤의 차례에는 글만 돌려줘 run이 끝나게 한다.
- `packages/memory-agent/tests/permission/approval.test.ts:19-49`: `ask` 모드의 승인 대기
  (`page.pending()[0]`의 `metadata.toolName`, `page.resolve(() => true)`).
- 한 `testAgent` block이 프로젝트를 나눠 쓰므로 권한 모드마다 block을 따로 둔다.

### 지킬 규칙 (`AGENTS.md`, `CLAUDE.md`에서)

- `let`, `while`을 쓰지 않는다. `unknown` 타입(라이브러리가 내보내는 타입을 쓴다), lint를 끄는 주석을 쓰지
  않는다.
- Effect v4의 표준 스타일: guard는 `Effect.when`, 짧게 끊는 조건은 `if`. 뜻 없는 `(x) => f(x)` wrapper를 쓰지
  않는다.
- 모양만 바꾸는 편집을 하지 않는다. 진단하려고 추적되는 파일을 임시로 고치지 않는다.
- 이름·주석·문서에 지어낸 말을 쓰지 않는다. 코드의 주석은 영어, 문서와 commit 메시지는 한국어다.
- 화면의 글은 Lingui 메시지다. 서술은 합니다체, 질문은 해요체다.
- 고정된 표는 object literal로 쓴다(`Map`을 쓰지 않는다).

## Commands you will need

| 목적             | 명령                                                              | 기대      |
| ---------------- | ----------------------------------------------------------------- | --------- |
| 새 worktree 준비 | 루트에서 `vp install`, 이어서 `vp run turbovec#build`             | exit 0    |
| typecheck        | `vp run memory-agent#typecheck`, `vp run agent#typecheck`         | exit 0    |
| lint             | 루트에서 `vp lint` (`agent#typecheck` 뒤에)                       | exit 0    |
| 서버 테스트      | `cd packages/memory-agent && vp test run --maxWorkers=4 <파일들>` | 모두 통과 |

전체 suite는 돌리지 않는다. 이 계획의 **고른 서버 테스트**는 아래다.

```
tests/code-tool.test.ts tests/code-sandbox.test.ts tests/code-skills.test.ts tests/written-strings.test.ts
tests/permission tests/tool-effects.test.ts tests/model/tool-schema.test.ts tests/lazy-tools.test.ts
tests/chat tests/golden tests/agents/async-subagents.test.ts tests/kanban-tools.test.ts
```

golden을 다시 만들 때는 `tests/golden`을 먼저 돌리고 그 뒤에 `tests/model/requests.test.ts`를 돌린다(뒤의 것이
앞의 것이 쓴 파일을 읽는다). 둘 다 고른 테스트에 든다.

`Hook timed out in 10000ms`나 `Test timed out in 5000ms`가 부하 때문에 나면 그 파일만 다시 돌린다.

Lingui 메시지를 더하면 `.po`를 다시 뽑는다: `vp run agent#i18n:extract`. 검사는 `vp run agent#i18n:check`다.
commit hook(`.vite-hooks/pre-commit`의 `vp staged`)이 `vp check --fix`, 두 `i18n:check`, 문구 검사
(`node lint/wording/check/main.ts check`)를 돌린다.

## Scope

**In scope**

- `pnpm-workspace.yaml`(catalog에 `acorn` 한 줄), `packages/memory-agent/package.json`(dependencies에
  `"acorn": "catalog:"`), 그 변경이 만드는 `pnpm-lock.yaml`
- 새 파일 `packages/memory-agent/src/code/written-strings.ts`, `packages/memory-agent/src/code/README.md`
- `packages/memory-agent/src/tools/code.ts`, `tools/definitions.ts`(`gatedToolNames`), `tools/README.md`,
  `packages/memory-agent/README.md`(`91`줄 근처의 "묻지 않는 도구만 함수로 부름")
- `packages/memory-agent/src/agent/chat.ts`와 `subagents/subagents.ts`(`forRunTools`를 부르는 줄과 그 주석)
- `packages/memory-agent/src/permissions/classifier.ts`(안내에 한 문단)
- `packages/memory-agent/tests/code-tool.test.ts`, `tests/code-skills.test.ts`(`forRunTools`의 새 인자
  `{ asking: HashSet.empty(), needsApproval: false }`만), 새 파일 `tests/written-strings.test.ts`, 새 파일
  `tests/permission/program-review.test.ts`, `tests/tool-effects.test.ts`(필요하면)
- 다시 만든 golden: `tests/golden/__golden__/**`와 `tests/model/__golden__/requests/*.json`(`run_code`의 설명이
  들어 있다. `tests/model/requests.test.ts`가 `tests/golden/__golden__`을 읽어 만든다)
- `apps/agent/app/entry/chat/approval.tsx`, 그 변경이 만드는 `.po` 파일
- `docs/decisions.md`(끝에 항목 하나)

**Out of scope (건드리지 않는다)**

- ts 스킬(`codeSkills`, `run_skill`)이 받는 도구, `save_code_skill`의 검토 안내와 승인 카드의 안내 글.
- `loop/run.ts`, `permissions/gate.ts`, `subagents.ts`의 `relayDecision`: 이미 있는 문을 그대로 쓴다.
- `programCallable` 표의 값(run을 조종하는 도구는 계속 못 부른다).
- `notify_session`(계획 042의 일이다).
- `packages/turbovec/**`, `packages/memory-agent/src/memory/native-search/**`: 다른 작업자의 것이다.

## Git workflow

- 이 worktree의 branch에만 commit한다. push, merge, PR 만들기, `main` 건드리기를 하지 않는다.
- commit은 셋이다. 메시지는 아래 Step에 적은 그대로 쓰고, 끝에 빈 줄을 두고
  `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`을 넣는다.
- commit마다 두 typecheck, 루트 `vp lint`, 그 Step의 테스트가 통과해야 한다.

## Steps

### Step 1: 코드에 적힌 문자열을 읽는다 (`src/code/written-strings.ts`)

1-1. `pnpm-workspace.yaml`의 `catalog:`에 `acorn`을 더한다. 버전은 `vp info acorn version`(또는
`pnpm view acorn version`)이 알려 주는 최신 8.x를 그대로 적는다(catalog의 다른 줄처럼 고정 버전). 목록은
알파벳 순서를 따른다. `packages/memory-agent/package.json`의 `dependencies`에 `"acorn": "catalog:"`를 `sucrase`
줄과 같은 모양으로 더한다. 루트에서 `vp install`.

1-2. 새 파일 `packages/memory-agent/src/code/written-strings.ts`. 뜻은 아래와 같다(모양은 저장소의 스타일에
맞춘다).

```ts
import { parse, tokTypes, type Token } from "acorn";
import { HashSet, Predicate, Result } from "effect";
import { transform } from "sucrase";

interface Script {
  /** The program as the sandbox runs it: its types removed. */
  readonly text: string;
  readonly tokens: ReadonlyArray<Token>;
}

/** The script and its tokens; no tokens when the code does not parse. */
const scriptOf = (code: string): Script =>
  Result.getOrElse(
    Result.try(() => {
      const text = transform(`async function __program() {\n${code}\n}`, {
        transforms: ["typescript"],
        disableESTransforms: true,
      }).code;
      const tokens: Array<Token> = [];
      parse(text, { ecmaVersion: "latest", sourceType: "script", onToken: tokens });
      return { text, tokens };
    }),
    (): Script => ({ text: "", tokens: [] }),
  );

/**
 * The strings a program's code writes out in full: its string literals, and its template literals
 * without `${}`. A reviewed tool's call runs in the program only with these (`tools/code.ts`), so
 * whoever reviewed the code read every string such a call can carry. A string the program builds
 * (joined, read from a call's result, parsed from text) is not one, nor is text in a comment or in
 * a type. Nor is a literal with an escape: its value is not the text the reviewer read.
 */
export const writtenStrings = (code: string): HashSet.HashSet<string> => {
  const { text, tokens } = scriptOf(code);
  return HashSet.fromIterable(
    tokens.flatMap((token, index) => {
      const quoted =
        token.type === tokTypes.string &&
        text.slice(token.start + 1, token.end - 1) === token.value;
      const template =
        token.type === tokTypes.template &&
        tokens[index - 1]?.type === tokTypes.backQuote &&
        tokens[index + 1]?.type === tokTypes.backQuote &&
        text.slice(token.start, token.end) === token.value;
      return Predicate.isString(token.value) && (quoted || template) ? [token.value] : [];
    }),
  );
};
```

- `transform`의 옵션은 `src/code/worker.ts:76-79`와 같아야 한다(프로그램이 도는 글과 같은 글을 읽는다).
- acorn의 `onToken`에 배열을 주면 parser가 token을 거기에 넣는다. 문자열 token의 `value`는 escape를 푼 값이다.
  template은 `` ` ``(`tokTypes.backQuote`), `tokTypes.template`, `${`(`tokTypes.dollarBraceL`)의 줄로 나온다.
  `${}`가 없는 template은 `` ` `` · template · `` ` `` 세 token이다.
- `Result.try`는 thunk도 `{ try, catch }`도 받는다(`worker.ts:74-80`이 뒤의 것을 쓴다).
- 문자열 token은 따옴표를 포함한 자리(`start`, `end`)를 가진다. template token의 자리는 따옴표를 빼고 내용만이다.
  줄바꿈을 `\r\n`으로 쓴 template은 값이 `\n`으로 바뀌어 세지 않게 된다. 그대로 둔다.

1-3. 새 파일 `packages/memory-agent/tests/written-strings.test.ts`. `vite-plus/test`의 `describe`/`it`/`expect`를
쓴다(Effect가 필요 없다). 아래를 확인한다.

1. `'a'`, `"b"`, `` `c` ``가 든 코드 → `a`, `b`, `c`가 있다.
2. escape가 든 literal은 세지 않는다: `"line\nbreak"`, `'it\'s'`, `"\x72m"`, `"\u0072m"` → 푼 값(`line⏎break`,
   `it's`, `rm`)이 없다. 실제 줄바꿈이 든 template(`` `a⏎b` ``) → `a⏎b`가 있다. `"it's"` → `it's`가 있다.
3. `` `x${y}z` `` → `x`도 `z`도 `xz`도 없다.
4. `"a" + "b"` → `a`와 `b`는 있고 `ab`는 없다.
5. `// "in a comment"`와 `/* "block" */` → 없다.
6. `const x: "typed" = y as "cast";` → `typed`도 `cast`도 없다(type 자리는 sucrase가 지운다).
7. `JSON.parse('{"k":"inner"}')` → `{"k":"inner"}`는 있고 `inner`는 없다.
8. 문법이 틀린 코드(`const = ;`) → 빈 집합이다(던지지 않는다).
9. `await external_x({ text: "top" }); return 1;`(함수 밖의 `await`와 `return`) → `top`이 있다(함수 본문으로
   읽는다).

1-4. `packages/memory-agent/src/code/README.md`의 파일 설명에 `written-strings.ts` 한 줄을 더한다(그 README의
다른 줄 모양을 따른다).

**Verify**: `vp run memory-agent#typecheck` exit 0. `cd packages/memory-agent && vp test run --maxWorkers=4
tests/written-strings.test.ts tests/code-sandbox.test.ts` 통과. 루트 `vp lint` exit 0.

**Commit**: `feat(code): 프로그램의 코드에 적힌 문자열을 읽는다`

### Step 2: 프로그램이 검토 대상 도구를 부르고, `run_code`가 문을 지난다

2-1. `packages/memory-agent/src/tools/code.ts`.

`programMayCall`은 "run을 조종하지 않고 이름이 식별자가 되는가"만 본다.

```ts
/** Whether a program may call the tool at all: it does not steer the run, and its name makes an identifier. */
const programMayCall = (name: string) =>
  !HashSet.has(notCallable, name) && identifierName.test(name);
```

`forRunTools`의 인자를 바꾼다.

```ts
    forRunTools: (
      tools: ReadonlyArray<RunTool>,
      {
        asking,
        needsApproval,
      }: {
        /** The tools the run's gate decides by name (approvals, reviews). */
        readonly asking: HashSet.HashSet<string>;
        /** `run_code` itself asks the user about a program that names a reviewed tool (`ask` mode). */
        readonly needsApproval: boolean;
      },
    ) => {
```

그 안에서:

```ts
const callable = tools.filter(({ tool }) => programMayCall(tool.name));
/** The tool asks before it runs here: by its own approval, or by the gate. */
const reviewed = ({ tool }: RunTool) =>
  isTruthy(tool.needsApproval) || HashSet.has(asking, tool.name);
const free = callable.filter(Predicate.not(reviewed));
/**
 * The reviewed tools the code names. A program gets only these beside the free ones, so it
 * cannot reach a reviewed tool under a name it builds.
 */
const offered = callable.filter(
  (candidate) => reviewed(candidate) && candidate.tool.name !== saveCodeSkillSpec.name,
);
const named = (code: string) =>
  offered.filter(({ tool }) =>
    // The whole name: `external_read` is not named by `external_read_all`.
    new RegExp(`external_${tool.name}(?![A-Za-z0-9_])`).test(code),
  );
```

- `save_code_skill`은 검토 대상인 run의 프로그램에 주지 않는다(설계 6). `saveCodeSkillSpec`은
  `./definitions.ts`에서 온다. `full` 모드에서는 `reviewed`가 아니므로 `free`에 들어 지금처럼 부른다.
- 도구 이름은 `identifierName`(`/^[A-Za-z0-9_]+$/`)을 지난 것뿐이라 정규식에 그대로 넣어도 된다.

`run_code`:

```ts
        runCode: runTool({
          ...runCode(
            free.map(({ tool }) => tool.name),
            offered.map(({ tool }) => tool.name),
          ),
          needsApproval,
          // A program that names no reviewed tool does only what calls without approval do.
          plan: (input) =>
            Effect.succeed(
              named(input.code).length === 0
                ? CallPlan.Ungated({ params: input })
                : CallPlan.AsGiven<typeof input>(),
            ),
          handler: ({ code, timeoutSeconds }, call) =>
            runProgram(
              code,
              null,
              secondsOf(timeoutSeconds, runCodeSeconds),
              programFunctions(call.toolCallId, free, named(code), writtenStrings(code)),
            ),
        }),
```

`codeSkills`는 `programFunctions(call.toolCallId, free, [], HashSet.empty())`로 부른다(ts 스킬은 지금처럼 검토
대상 도구를 받지 않는다). 그 위의 주석(`241-245`)을 맞게 고친다.

`programFunctions`가 검토 대상 도구의 호출을 값으로 가른다.

```ts
/** The strings in a call's arguments, at any depth: values and object keys. */
const stringsIn = (value: JsonValue): ReadonlyArray<string> =>
  Predicate.isString(value)
    ? [value]
    : isJsonArray(value)
      ? value.flatMap(stringsIn)
      : Predicate.isObject(value)
        ? Object.entries(value).flatMap(([key, inner]) => [key, ...stringsIn(inner)])
        : [];

const shown = (text: string) => JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}…` : text);

/**
 * The arguments a reviewed tool's call runs with in a program. A call its plan leaves ungated runs
 * as it would for the model. Any other runs only when the code wrote every string of its arguments,
 * so the review of the code covered it; the program cannot wait for another review.
 */
const reviewedArguments =
  (written: HashSet.HashSet<string>) =>
  ({ tool, plan }: RunTool, args: JsonValue): Effect.Effect<JsonValue, ProgramCallFailed> => {
    const unwritten = stringsIn(args).filter((text) => !HashSet.has(written, text));
    /** `run`, when the code wrote every string of the arguments the program gave. */
    const whenWritten = (run: JsonValue) =>
      unwritten.length === 0
        ? Effect.succeed(run)
        : Effect.fail(
            ProgramCallFailed.make({
              message: `not_reviewed: external_${tool.name} runs in a program only when the code writes every string of its input as a string literal. Not written: ${unwritten.slice(0, 3).map(shown).join(", ")}. Write the value in the code, or call ${tool.name} yourself.`,
            }),
          );
    return Option.match(Option.fromNullishOr(plan), {
      onNone: () => whenWritten(args),
      onSome: (planOf) =>
        Effect.flatMap(
          planOf(args),
          CallPlan.$match({
            Ungated: ({ params }) => Effect.succeed(params),
            AsGiven: () => whenWritten(args),
            Rewritten: ({ params }) => whenWritten(params),
          }),
        ),
    });
  };
```

- `Rewritten`도 프로그램이 **넘긴** 인자(`args`)의 문자열을 검사하고, 통과하면 바꾼 `params`로 돌린다(위의
  `unwritten`은 `args`에서 센다).
- `isJsonArray`는 `Schema.is(Schema.Array(JsonValue))`다(`Array.isArray`는 `readonly JsonValue[]`를 `any[]`로
  좁힌다). object는 `loop/run.ts:638`의 `Predicate.isObject(params)`가 본보기다. `unknown`·`any`로 넓히지 않는다.
- object의 key도 검사한다: `external_x({ [built]: 1 })`로 만든 글을 실어 보내지 못하게 한다.

`programFunctions(parent, free, reviewedTools, written)`은 `free`의 도구를 지금처럼 묶고, `reviewedTools`의
도구는 `reviewedArguments(written)(tool, args)`가 준 `params`를 `prepare`에 넘겨 돌린다. 호출 id(`nextId`)는
지금처럼 인자가 받아들여진 호출만 센다(`prepare`가 성공한 뒤에 센다). 거절된 호출은 세지 않는다.

`describe(names, reviewed)`와 `runCode(names, reviewed)`가 인자 둘을 받는다(지금은 하나다, `code.ts:101`,
`209`). `names`는 늘 부를 수 있는 도구, `reviewed`는 검토 대상 도구(`offered`)의 이름이다. 문장 `"Tools that ask before they run are not available here; call those yourself."`를
아래로 바꾼다.

```ts
    reviewed.length === 0
      ? ""
      : `A program that names any of ${reviewed.map((name) => `external_${name}`).join(", ")} is reviewed before it runs, as a call of those tools is. In the program such a call runs only when the code writes every string of its input as a string literal without escapes (a value built or read while the program runs is refused; write a multi-line value as a template literal with real line breaks); the call then throws, and you call that tool yourself. A call that needs no review on its own (run_command with access "read") runs with any input.`,
```

빈 문장은 `join(" ")`에서 빠지게 한다(`.filter`로 걸러 공백 둘이 생기지 않게 한다). `Available:` 목록은 `names`와
`reviewed`를 합친 이름이다(프로그램이 부를 수 있는 것 전부).

import: `CallPlan`(`./run-tool.ts`), `Option`, `Predicate`(`effect`), `saveCodeSkillSpec`(`./definitions.ts`),
`writtenStrings`(`../code/written-strings.ts`).

2-2. `packages/memory-agent/src/tools/definitions.ts`의 `gatedToolNames`에 `"run_code"`를 더하고 주석을 고친다.

```ts
/**
 * Names of the tools that never run without an approval, in either permission mode. Two call plans
 * make exceptions: a run_command call that only looks (access "read", `approved.ts`), and a
 * run_code program that names none of these tools (`code.ts`).
 */
export const gatedToolNames = HashSet.fromIterable([
  saveCodeSkillSpec.name,
  runCommandSpec.name,
  writeOutsideFileSpec.name,
  deleteOutsideFileSpec.name,
  "run_code",
]);
```

`definitions.ts`에 `code.ts`를 import하지 않는다(브라우저 모듈이다). 이름은 글자로 적는다. `run_code`는
`programCallable`에서 `false`라 프로그램이 부르지 못하는 것은 그대로다.

2-3. 부르는 곳.

`agent/chat.ts:2136-2146`:

```ts
          {
            asking: project.permissionMode === "full" ? HashSet.empty() : gated,
            needsApproval: project.permissionMode === "ask",
          },
```

그 위의 주석(`2131-2133`) 첫 문장을 고친다: "A program calls the run's tools as the model would. A tool that
asks first runs in it only with the strings its reviewed code writes (`tools/code.ts`)."

`subagents/subagents.ts:677-680`:

```ts
// The child has no page to ask on: its run_code waits on the relay gate, as its other gated calls do.
const programs = codeTools.forRunTools(ownTools, {
  asking: binding.project.permissionMode === "full" ? HashSet.empty() : binding.gated,
  needsApproval: false,
});
```

원래 주석 `// The calls that would wait on the relay gate stay with the child.`는 지운다(이제 맞지 않는다).

`tests/code-skills.test.ts:100`의 호출도 새 인자(`{ asking: HashSet.empty(), needsApproval: false }`)로 고친다.

`binding.gated`가 어디서 오는지 확인한다(`chat.ts:2123`의 `gated`, `kanban/subagent-card-agent.ts:267`의
`gatedToolNames`, 쓰는 곳 `371`, `475`, `605`). 둘 다 `gatedToolNames`를 담으므로 `run_code`가 든다. **하위 agent에 주는 `binding.gated`에
`run_code`가 없는 길이 있으면 STOP이다**(그 하위 agent의 프로그램이 검토 없이 검토 대상 도구를 부른다).

2-4. `packages/memory-agent/tests/code-tool.test.ts`를 고치고 더한다. `forRunTools`의 새 인자에 맞춘다
(`{ asking: HashSet.make("write_outside_file"), needsApproval: false }`).

1. 지금의 테스트: 이름을 `"a program calls the run's tools, but none that steer the run"`으로 바꾼다. 설명은
   `Available: external_echo_text, external_write_outside_file, external_approve_me, external_read_file.`를
   담는다(순서는 실제 구현에 맞춘다). 프로그램이 `typeof external_write_outside_file`과
   `typeof external_approve_me`를 적으므로 그 둘은 `"function"`, `external_update_plan`은 `"undefined"`다.
2. `"a reviewed tool runs in a program with the strings its code writes"`: `external_write_outside_file({ text: "hi" })`는
   결과를 준다. `external_write_outside_file({ text: ["h", "i"].join("") })`은 `not_reviewed:`로 시작하는 message로
   던진다(프로그램이 `.catch((error) => error.message)`로 잡는다). **이 테스트의 코드에 `"hi"`가 literal로 따로
   있으면 안 된다**: 거절을 보는 호출은 코드 어디에도 literal로 없는 값(예: `["x", "y"].join("")`의 `xy`)을 쓴다.
   `` `plain` `` template은 지나고 `` `a${1}b` ``는 거절된다. `needsApproval`인 `approve_me`도 같다.
3. `"a call its plan leaves ungated runs with any string"`: `plan`이 `text`가 `read:`로 시작하면
   `Ungated({ params })`, 아니면 `AsGiven`을 주는 검토 대상 도구를 만든다. `"read:" + name`처럼 만든 값으로
   불러도 돈다. `Rewritten({ params: { text: "rewritten" } })`을 주는 도구는 literal로 부르면 handler가
   `rewritten`을 받고, 만든 값으로 부르면 거절된다.
4. `"a program that names no reviewed tool does not reach one"`: 코드가
   `return typeof globalThis["external_" + "approve_me"];`이면 `"undefined"`다.
5. `"run_code is gated only for a program that names a reviewed tool"`: `runCode.plan`을 직접 부른다.
   `{ code: "return await external_echo_text({ text: 'a' });" }` → `Ungated`. `external_approve_me`를 적은
   코드 → `AsGiven`. `needsApproval: true`로 만든 `runCode.tool.needsApproval`은 `true`다.
6. `"with nothing asking, every tool is free"`: `asking`이 비고 `needsApproval`인 도구가 없으면 어떤 코드든
   `plan`이 `Ungated`고, 만든 값으로 `external_write_outside_file`을 불러도 돈다(`full` 모드).
7. 거절된 호출은 id를 세지 않는다: 거절 하나 뒤의 받아들여진 호출의 id가 `call-run_code#1`이다.
8. 만든 key는 거절된다: `external_approve_me({ text: "a", [["k", "2"].join("")]: "a" })` → `not_reviewed:`
   (schema가 남는 key를 버리기 전에 검사한다는 뜻이다. 검사는 프로그램이 넘긴 인자에 한다).
9. 이름의 앞부분만 같은 도구는 받지 않는다: 검토 대상 `read`와 `read_all`이 있고 코드가 `external_read_all`만
   적으면 `typeof globalThis["external_" + "read"]`가 `"undefined"`다.
10. `save_code_skill`이라는 이름의 검토 대상 도구는 코드가 이름을 적어도 받지 않는다(`"undefined"`). `asking`이
    비면 받는다.

2-5. 새 파일 `packages/memory-agent/tests/permission/program-review.test.ts`. `auto-review.test.ts`의 머리와
`autoSession`을 본보기로 한다. responder는 사용자 글이 `program: `로 시작하면 그 뒤의 글을 코드로 하는
`run_code` 호출을 돌려주고(id는 `scopedCallId("call-program", sessionId)`), 그 밖에는
`sessionScopedResponder`에 넘긴다. **responder는 먼저 history의 끝이 그 id의 tool 메시지인지 본다**: 도구 결과가
온 뒤에도 마지막 사용자 글은 `program: `로 시작하므로, 글머리부터 보면 같은 호출을 끝없이 되풀이한다. 결과가
왔으면 글만 돌려줘 run을 끝낸다(`tests/support/provider.ts:241` 근처의 기본 답을 써도 된다). 검토 모델의 차례(`You review one tool call`)도 `sessionScopedResponder`가
답한다(코드에 `block-me`가 있으면 `block`, `ask-me`면 `ask`).

`auto` block:

1. 검토 대상 도구를 적지 않은 프로그램(`return 1;`)은 검토 없이 돈다: `page.pending()`이 비고
   `PermissionReviews.latest(sessionId, callId)`가 없다(null/undefined 중 실제가 주는 것).
2. `external_run_command`를 적은 프로그램은 검토 모델이 본다: review가 `{ decision: "allow", decidedBy:
   "classifier" }`다(`toolName` 필드가 있으면 `run_code`인 것도 본다). 프로그램 안의 `run_command` 호출(`access: "write"`, literal 인자)이
   돈다(결과에 그 출력이 있다). `run_command`의 입력 모양은 `RunCommandInput`
   (`src/tools/definitions.ts`)을 읽어 맞춘다.
3. 코드에 `block-me`가 든 그런 프로그램은 돌지 않는다: 도구 결과가 권한 검토의 거절이다
   (`auto-review.test.ts`의 "never runs a blocked call" 테스트가 보는 방식 그대로 본다:
   `page.answer()`가 `blocked_by_permission_review`를 싣는다).
4. 코드에 `ask-me`가 든 그런 프로그램은 사용자를 기다린다: `page.pending()`이 하나고 `metadata.payload.toolName`이
   `run_code`다. `page.resolve(() => true)` 뒤에 돈다.

`ask` block(다른 `testAgent` block, `setPermissionMode(project.id, "ask")`):

5. `external_run_command`를 적은 프로그램은 승인을 기다린다: `page.pending()[0]`이 `{ reason: "tool_call",
   metadata: { kind: "approval", toolName: "run_code" } }`다. 승인하면 돈다.
6. 적지 않은 프로그램은 기다리지 않는다.

sandbox(`run_command`의 실제 실행)를 테스트 환경이 못 돌리면, 2번과 5번의 "돈다"는 `run_code`의 결과가
`status`를 가진다(검토에서 막히지 않았다)는 것까지만 확인하고 보고에 적는다.

**Verify**: 두 typecheck exit 0. 루트 `vp lint` exit 0. 고른 서버 테스트 통과. golden이 바뀌면 차이를 읽는다:
`run_code`의 설명 글과 그 도구 목록만 달라야 한다. 그 밖의 차이는 STOP이다. golden은 `vp test run -u <파일>`로
다시 만든다.

**Commit**: `feat(tools): 프로그램이 검토 대상 도구를 부르고, 그 코드를 돌기 전에 검토한다`

### Step 3: 검토 모델의 안내, 승인 카드, 문서

3-1. `packages/memory-agent/src/permissions/classifier.ts`의 `reviewInstructions`에서 `run_command runs its sh
script once, …` 문단 바로 뒤에 빈 줄을 두고 한 문단을 더한다.

```
run_code runs a TypeScript program once, in a sandbox that reaches nothing but the agent's own tools, which the program calls as external_<tool name>(input). Only a program that names a reviewed tool (run_command, write_outside_file, delete_outside_file, an MCP tool) reaches you, and no review follows this one. While the program runs, a call of a reviewed tool that would need a review on its own runs only when every string of its input is written in the code as a string literal without escapes; a call with any other string is refused. So judge every such call the program can make as you would judge that tool call alone, and take each string literal in the code as a value any of those calls may receive. Allow when all of them would be allowed; otherwise answer as you would for the riskiest one.
```

3-2. `apps/agent/app/entry/chat/approval.tsx`.

- `GatedCall`에 `| { readonly tool: "run_code"; readonly code: string }`을 더한다.
- decoder: `Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ code: Schema.String })))`. 서버의
  `RunCodeInput`을 import하지 않는다.
- `decodeCall`에 `Match.when("run_code", …)`.
- `describe`에 아래를 더한다(모양은 `run_command`의 것을 따른다).
  - `title: msg\`이 프로그램을 실행할까요?\``, `modelReason: undefined`, `icon: CodeXmlIcon`. `run_code`의 입력에는
    `reason`이 없어 카드가 "모델이 이유를 적지 않았습니다"를 보인다(MCP 카드와 같다). 그대로 둔다.
  - 본문: `<pre className={\`max-h-60 ${codeBlock}\`}>{code}</pre>`와 안내
    `<Trans>프로그램은 코드 샌드박스에서 이 앱의 도구를 부릅니다. 승인이 필요한 도구는 인자의 문자열이 모두 이 코드에 적혀 있을 때만 실행하고, 그렇지 않은 호출은 거부합니다. 그 호출은 하나씩 묻지 않습니다.</Trans>`
- `vp run agent#i18n:extract`로 `.po`를 다시 뽑는다. 문구 검사가 글을 막으면 뜻을 지키며 고치고 보고에 적는다.

3-3. 문서.

- `packages/memory-agent/src/tools/README.md`의 `21`, `51`줄(`gatedToolNames` 설명)에 `run_code`와 그 예외를
  더하고, `35`줄(`CodeTools`) 옆에 "검토 대상 도구는 코드에 적힌 문자열로만 부른다"를 한 문장으로 적는다.
- `packages/memory-agent/README.md:91` 근처의 "묻지 않는 도구만 함수로 부름"을 새 규칙에 맞게 고친다.
- `docs/decisions.md` 끝에 아래 항목을 더한다. 2812, 2815줄 근처의 옛 문장("지금 모드에서 묻는 도구는 부르지
  못한다", "승인·검토는 묻는 도구를 빼서 지킨다")에는 `(2026-11-28 "프로그램이 검토 대상 도구를 부르고…"로
  바뀜)`을 같은 문서의 다른 "바뀜" 표기 방식에 맞춰 붙인다. 표기 방식을 못 찾으면 새 항목의 "바꾸는 것"에만
  적는다.

```markdown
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
  - 도는 중의 검토 대상 호출은 그 도구의 `plan`이 `Ungated`면 바로 돈다. 아니면 인자의 모든 문자열이 코드에
    문자열 literal(따옴표 문자열, `${}` 없는 template. escape가 든 것은 빼고)로 적혀 있을 때만 돈다. object의
    key도 본다. 아니면 그 호출만
    `not_reviewed`로 실패하고 프로그램은 계속 돈다. 다시 검토하지 않는다.
  - 코드에 적힌 문자열은 프로그램이 도는 글(sucrase로 type을 지운 것)을 acorn으로 읽어 얻는다. 주석과 type
    자리의 글자, 이어 붙인 값은 세지 않는다. 숫자·boolean·null은 검사하지 않는다.
- 달라지는 동작: `ask`·`auto` 모드의 프로그램이 `run_command`, 프로젝트 밖 파일 쓰기·지우기, MCP 도구를 부를
  수 있다. 그 이름을 적은 프로그램은 읽기 전용 호출만 해도 돌기 전에 검토를
  받는다.
- 바꾸지 않는 것: ts 스킬(`run_skill`)은 검토 대상 도구를 받지 않는다. `save_code_skill`은 `ask`·`auto`의
  프로그램에서 부르지 못한다(저장은 뒤의 실행을 다시 묻지 않게 하는 승인이라 제 카드에서 받는다). run을 조종하는 도구(`programCallable`의
  `false`)는 프로그램이 부르지 못한다.
- 바꾸는 것: "모델이 쓴 TypeScript로 도구를 묶어 부른다"의 "지금 모드에서 묻는 도구는 부르지 못한다"와
  "승인·검토는 묻는 도구를 빼서 지킨다".
```

**Verify**: 두 typecheck exit 0. 루트 `vp lint` exit 0. `vp run agent#i18n:check` exit 0. 고른 서버 테스트 통과.

**Commit**: `feat(permissions): 프로그램의 승인 카드와 검토 안내를 더하고 결정을 적는다`

## Test plan

- unit(`tests/written-strings.test.ts`): literal의 종류, escape, template, 주석, type, 문법 오류.
- unit(`tests/code-tool.test.ts`): 이름을 적은 프로그램만 받는다, 적힌 문자열로만 돈다, `Ungated`·`Rewritten`,
  `run_code`의 `plan`, 아무것도 묻지 않는 run.
- 통합(`tests/permission/program-review.test.ts`): `auto`의 허용·막기·묻기, `ask`의 승인 대기, 이름을 적지 않은
  프로그램은 그대로.
- 기존 테스트가 그대로 통과한다: `tests/permission`, `tests/chat`, `tests/golden`, `tests/code-skills.test.ts`.

## Done criteria

- [ ] `vp run memory-agent#typecheck`, `vp run agent#typecheck`, 루트 `vp lint`가 exit 0이다.
- [ ] 고른 서버 테스트가 통과한다.
- [ ] `rg -n 'Tools that ask before they run' packages/memory-agent/src`가 아무것도 찍지 않는다.
- [ ] `rg -n '"run_code"' packages/memory-agent/src/tools/definitions.ts`가 한 줄을 찍는다.
- [ ] `rg -n 'forRunTools\(' packages/memory-agent/src packages/memory-agent/tests`가 찍는 호출이 모두 새 인자
      (`{ asking, needsApproval }`)를 준다.
- [ ] `rg -n 'code\.ts|written-strings' packages/memory-agent/src/tools/definitions.ts`가 아무것도 찍지 않는다.
- [ ] `rg -n 'programFunctions\(' packages/memory-agent/src/tools/code.ts`에서 `codeSkills` 쪽 호출이 검토 대상
      도구를 넘기지 않는다(빈 배열).
- [ ] `git diff --stat c792d2de..HEAD`의 파일이 모두 "In scope" 안이다.
- [ ] `docs/decisions.md`의 끝에 새 항목이 있다.

## STOP conditions

- Drift check에서 발췌와 실제 코드의 뜻이 다르다.
- acorn의 token이 Step 1-2에 적은 모양(`tokTypes.string`의 `value`가 푼 문자열, `${}` 없는 template이
  `backQuote`·`template`·`backQuote`)과 다르다.
- 프로그램이 `run_code`의 문을 지나지 않고 검토 대상 도구의 함수를 받는 길이 있다(예: `plan`이 `Ungated`인데
  handler가 그 도구를 묶는다, 하위 agent의 `binding.gated`에 `run_code`가 없다).
- 하위 agent에 `needsApproval: true`인 `run_code`가 넘어간다.
- ts 스킬이 검토 대상 도구를 받게 된다. `ask`·`auto`의 프로그램이 `save_code_skill`을 받게 된다.
- `gatedToolNames`에 `run_code`를 더했을 때 `tests/tool-effects.test.ts`나 다른 쓰는 곳이 뜻이 달라져 고칠 수
  없다.
- golden에 `run_code`의 설명 밖의 차이가 있다.
- 동작이나 사양을 정해야 하는 일이 나온다. 스스로 정하지 말고 `NEEDS-DECISION: <질문과 선택지>`로 보고한다.

## Maintenance notes

- 새 검토 대상 도구는 따로 할 일이 없다: `needsApproval`이거나 문이 이름으로 잡으면 프로그램에서도 같은 규칙을
  따른다. 그 도구의 `plan`이 `Ungated`를 주는 호출만 만든 값으로 돈다.
- 계획 042가 `notify_session`의 `wake`를 검토 대상으로 만든다. `next_run`은 그 도구의 `plan`이 `Ungated`라
  프로그램에서 만든 글로도 남길 수 있고, `wake`는 코드에 적힌 글로만 깨운다.
- ts 스킬에 같은 규칙을 넓히려면 `save_code_skill`의 검토 안내(`classifier.ts`의 "Those calls are not reviewed
  one by one")와 승인 카드의 안내("승인이 필요한 도구는 부르지 못합니다"), 그리고 이 규칙 전에 승인된 스킬을
  어떻게 볼지를 함께 정해야 한다.
- 검토 대상 도구의 `reason` 같은 설명용 문자열도 코드에 적혀 있어야 한다. 모델이 자주 걸리면 설명 글을 고친다.
- `delete_outside_file`과 덮어쓰는 `write_outside_file`은 `expectedSha256`도 코드에 적혀 있어야 한다. 프로그램이
  읽어 온 hash로는 못 부르므로 사실상 직접 불러야 한다.
- 숫자는 검사하지 않는다. 숫자 배열로 만든 값을 MCP 도구에 실어 보낼 수 있다. 막으려면 숫자도 literal로 본다.
- 검토에서 볼 것: `named(code)`를 `plan`과 `handler`가 같은 함수로 계산하는가. `Rewritten`에서 넘긴 인자를
  검사하고 바꾼 인자로 돌리는가. 거절 메시지에 값이 80자를 넘겨 실리지 않는가.
