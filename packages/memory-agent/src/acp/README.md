# acp

## Overview

`packages/memory-agent/src/acp`는 Zed 같은 에디터에 ACP(Agent Client Protocol) 에이전트로 붙는 브리지다. 브리지는 저장소를 갖지 않는다. 실행 중인 앱 프로세스의 HTTP API(`createAppApi`)와 `ChatApi`를 불러 세션, 실행, 승인을 다룬다. 그래서 에디터에서 시작한 세션은 웹 페이지의 세션과 같다. `startAcpAgent`는 `packages/memory-agent/bin/context-agent-acp.ts`와 `apps/agent/server/main.ts`에서 호출된다. `tool-view.ts`는 도구 호출을 에디터용 제목, ACP `ToolKind`, 경로로 바꾼다. `file-diff.ts`는 파일을 바꾸는 도구 호출을 ACP `diff`(파일 전체의 전과 후)로 바꾼다. `model-options.ts`는 앱의 모델 목록을 ACP session config option(모델과 추론 강도 picker)으로 바꾼다. `board-command.ts`는 `/board` 명령을 읽고 그 답을 글로 쓴다. `image-command.ts`는 `/image` 명령으로 에디터에 묻고 이미지를 만들어 답을 쓴다. `skill-mentions.ts`는 prompt가 `$<이름>`으로 부른 skill을 먼저 읽게 하는 줄을 만든다. 보드를 읽고 고치는 일 자체는 `../goal-board`가 한다. `web-streams.ts`는 Effect Stream/Sink를 SDK용 Web stream으로 잇는다.

## Interface

- `startAcpAgent` — `(options: { stream: AcpStream; api: AppApi; openUrl? })`를 받는 ACP 에이전트 진입점. `openUrl`은 로그인 페이지를 이 컴퓨터의 브라우저로 여는 함수이고, 없으면 `runtime/open-in-browser.ts`의 `openInBrowser`를 쓴다(테스트는 자기 것을 넘긴다). 내부에서 `makeAcpAgent`를 부르고 `SecretRedactor.layer`를 제공한다. 호출처는 `bin/context-agent-acp.ts`, `apps/agent/server/main.ts`
- `createAppApi` — 앱 HTTP API 클라이언트를 만드는 dual 함수: `(baseUrl)`, `(baseUrl, fetcher)`, `(fetcher)(baseUrl)`. 반환 값에는 `auth`, `subscriptionAccounts`(`GET /api/accounts?provider=…`), `addAccount`·`cancelAccountLogin`(`POST /api/accounts`의 `add`·`cancel`), `projects`, `createSession`, `forkSession`(`POST /api/sessions/:id/fork`), `setSessionMcpServers`, `sessionSkills`(`GET /api/sessions/:id/skills`), `setDisabledSkills`(`POST /api/sessions/:id/disabled-skills`), `sessionState`, `cancel`, `approvals`, `answerApproval`, `request`가 있다. 보드에는 `board`(`GET /api/sessions/:id/board`), `kanban`(`GET /api/sessions/:id/kanban`, 칸반으로 돌 때는 루프 상태·판정 없는 결과·일정까지), `decisions`(`GET /api/sessions/:id/decisions`), `editBoard`(`POST /api/sessions/:id/board`), `boardIntent`(`POST /api/sessions/:id/kanban`), 보드 명령 `startKanban`·`restartKanbanLoop`·`recheckOutcomes`·`setGoalDependencies`·`retargetKanban`(같은 경로의 `KanbanCommand`), `answerDecision`(`POST /api/sessions/:id/decisions/:requestId`), `moveGoal`(`POST /api/projects/:id/kanban`의 `MoveGoal`)을 쓴다. `/image`는 `generateImage`(`POST /api/sessions/:id/images`, 저장한 `file`과 모델, 예상 비용)와 `setClaudeImageConsent`(`POST /api/settings/image`의 `cross_provider_media`)를 쓴다. 거절의 `approval`(`image_approval_required`가 돌려주는 승인)은 `AppRequestFailed.approval`에 담긴다
- `AppApi` — `createAppApi`가 반환하는 객체 타입
- `AppRequestFailed` — `status`, `code`, `message`, `reason`을 가진 `Schema.TaggedError`. 앱이 거절했거나 앱에 닿지 못했음을 나타낸다
- `AppRequestReason` — `TransportFailed` | `RequestRejected` | `InvalidResponse` TaggedUnion
- `requestFailure` — `{status, code, reason}`으로 `AppRequestFailed`를 만든다. message는 `${code} (${status})`
- `AuthSummary` — 앱의 현재 provider와 그 연결 상태 TaggedUnion: `signed-out` | `pending` | `signed-in` | `error`, 모두 `provider`를 가진다. `GET /api/auth`를 provider 없이 부르면 앱이 지금 쓰는 provider(전역 설정, 없으면 `openai`)로 답한다
- `defaultAppUrl` — 기본 앱 주소 `http://127.0.0.1:5173`. 주석에 따르면 `CONTEXT_AGENT_URL`로 바꿀 수 있다
- `ProjectSummary` / `SessionSummary` — 앱 응답 타입. 프로젝트는 `{id, root, name}`, 세션은 `{id, projectId}`
- `toolView` — 도구 이름을 `{title, kind}`로 바꾼다. 표에 없는 `mcp_<server>__<tool>` 이름은 `MCP server · tool`로, 그 밖의 이름은 원래 이름과 kind `other`로 보여 준다
- `ToolView` — 에디터 표시용 인터페이스 `{ title: string; kind: ToolKind }`
- `toolDetail` — 인자 JSON의 `path`·`command`·`query`·`task` 중 첫 값을 80자 제한(77자 + `…`)으로 돌려준다. 없으면 `null`
- `toolTitle` — dual `(name, argumentsJson)`. 에디터에 보일 도구 호출 제목이다. `run_skill`은 도구 제목 뒤에 ` · <스킬 이름>`을 붙이고, 그 밖의 도구는 `toolDetail`, 없으면 도구 제목을 쓴다
- `toolLocations` — dual `(argumentsJson, projectRoot)`. `path` 인자를 `path.resolve`로 절대 경로 `[{ path }]`로 바꾼다
- `FileChange` — 파일을 바꾸는 도구(`fileChangeToolNames`: `write_file`, `edit_file`, `delete_file`)와 그 인자의 TaggedUnion. `fileChangeOf`(dual `(name, argumentsJson)`)가 만든다
- `changedPath` — dual `(change, root)`. 바뀌는 파일의 절대 경로. 대화의 폴더 밖 파일이면 없다
- `FileText` — 모델이 읽는 모양의 파일: 비밀을 가린 글과 바이트의 sha256
- `proposedDiff` — `{change, path, current}`. 실행 전 바뀔 모습. `current`는 바뀜이 시작할 파일이다(승인을 기다리는 동안 읽은 파일)
- `provenDiff` — `{change, path, before, after}`. 읽은 파일이 증명하는 만큼의 diff. 새 파일은 `oldText: null`, 지운 파일은 `newText: ""`. 읽은 파일은 sha256이 `expectedSha256`과 같거나, 그 파일에 편집을 적용한 결과가 지금 파일과 같을 때만 쓴다. 그렇지 않은 편집은 지금 파일에서 새 글이 한 번만 나올 때 되돌려 읽는다. 어느 것도 안 되면 없다
- `offeredModels` — `{catalog, endpoint}`. `/api/models`의 목록을 picker의 모델로 바꾼다. value는 모델 id이고, 호환 endpoint의 모델은 `<account>:<id>`, 이름은 `<이름> (<endpoint 이름>)`이다(t3code 포크의 모델 slug와 같다)
- `modelOptions` — `{models, current}`. 대화가 쓰는 모델의 `model` select(category `model`)와, 추론 강도가 둘 이상이면 `reasoning_effort` select(category `thought_level`). 목록에 없는 지금 모델도 넣는다. 지금 모델이 없으면 빈 목록
- `pickedModel` — `{configId, value, models, current}`. 고른 값이 대화를 돌릴 모델. 다른 모델은 그 모델의 기본 추론 강도로 시작한다. 내놓지 않은 option이나 값이면 없다
- 문구 — Lingui 런타임 매크로 메시지(`msg`)로 쓰는 곳에 두고 `src/i18n.ts`로 푼다. `src/locales/ko.po`로 추출되고 `lint/wording`가 검사한다
- `answerBoardCommand` — `{api, sessionId, argument}`. `/board` 뒤의 글을 읽어 도움말, 보드 글이나 카드 하나의 글, 프로젝트의 열린 Plan 목록, 또는 변경이나 판단의 답과 그 결과를 한국어 글로 돌려준다(`board-command.ts`). 거절은 쉬운 말로 까닭을 돌려주고, 앱에 닿지 못할 때만 실패한다
- `runImageCommand` — `(context, prompt)`. `/image`를 돌려 답할 글을 돌려준다(`image-command.ts`). `context`는 `api`(`generateImage`, `setClaudeImageConsent`), `sessionId`, `toolCallId`, 에디터에 묻는 `ask`(고른 option id, 없으면 none), 알리는 `tell`, turn이 멈추면 끝나는 `stopped`다. `fileImageMarkdown`은 파일 경로를 t3code가 생성 이미지에 쓰는 Markdown 이미지로 쓴다(드라이브 경로는 `/`로, 목적지를 자르거나 푸는 글자는 escape)
- `withNamedSkillsRead` — `{text, skills}`. 글이 `$<이름>`으로 부른 `skills`마다 read_skill로 읽고 따르라는 줄을 처음 부른 순서로 하나씩 쓰고, 빈 줄 뒤에 글을 그대로 붙인다. `$`는 글의 처음이나 공백, 여는 괄호, 따옴표 뒤에 있어야 한다. 이름은 긴 것부터 맞추고, 이름 뒤에 글자, 숫자, `_`, `-`가 이어지면 그 이름이 아니다(`$reviewer`는 `review`가 아니다). 문장 부호나 조사는 이어져도 된다. 부른 skill이 없으면(`$HOME` 같은 글) 글 그대로다(`skill-mentions.ts`)
- `SdkStreams` — `Context.Service`(`memory-agent/acp/web-streams/SdkStreams`). `{readable, writable}` Web stream을 갖고, `SdkStreams.layer({input, output, closeOutput})`로 만든다
- 하위 디렉터리: 없음

- `/goal --stage`는 엔진 MCP `start_goal({ stageOnly: true })`와 같은 `stageOnly` 플래그를 씁니다. 보드를 읽고 고치는 `/board`는 `goal-board`의 하나로 합친 `change_goal_board` 변경(통합 `requeue`, Plan 전 `hold`·`release`, ready Plan을 승인하는 `start`, `pause`·`resume`)을 같이 쓰고, 카드의 `commitSha`와 보드의 `allHeld`도 같은 `GoalBoard`에서 옵니다.

## Invariants

- 브리지는 저장소를 갖지 않는다. DB, 벡터 인덱스, 모델 제공자 연결은 앱 프로세스가 갖는다. 브리지는 앱 HTTP API로만 상태를 다룬다(`app-api.ts` 주석)
- `session/new`는 세션을 만들기 전에 앱의 현재 provider가 로그인했는지 본다. 아니면 세션을 만들지 않고 거절한다. 구독 provider(ChatGPT, Claude)면 그 이름을 적은 auth-required(-32000, data `{provider}`)로 거절해 에디터가 로그인을 내놓게 하고, OpenAI 호환 endpoint면 로그인할 것이 없으므로 앱에서 endpoint를 확인하라는 내부 오류로 거절한다. 다른 요청에서 앱이 `login_required`로 거절해도 auth-required로 옮긴다
- 브리지는 앱이 이 컴퓨터의 loopback 주소(`127.0.0.1`, `localhost`, `isLoopbackApp`)에 있을 때만 `authMethods`로 구독 둘(`openai` "ChatGPT", `anthropic` "Claude", agent 방식)을 알린다. 로그인 페이지는 브리지가 도는 컴퓨터의 브라우저에서 열리고, provider는 앱이 도는 컴퓨터의 localhost로 돌려보내기 때문이다. 다른 컴퓨터의 앱이면 빈 목록을 알리고 `authenticate`를 거절한다
- `authenticate`(docs/decisions.md "에디터의 로그인을 ACP 브리지가 받는다")는 앱에 그 provider의 계정을 더하는 로그인을 시작하고(`add`, 이름은 `<이름> <계정 수 + 1>`), 앱이 답한 로그인 페이지를 연다. 그 뒤 `loginPollMs`(1초)마다 로그인을 읽어 끝나기를 기다린다. 끝난 로그인이 `completed`면 성공으로, 실패, 취소, 키체인 오류면 그 까닭으로 답한다. `loginWaitMs`(150초) 안에 끝나지 않으면 멈췄다고 답한다. 앱의 로그인은 2분이 지나면 스스로 끝난다. 실패로 끝나면 앱의 로그인을 `cancel`해서 앱이 브라우저를 기다리지 않게 한다. 알리지 않은 방식이면 invalid params로 거절한다
- `session/new`는 `_meta["context-agent"]`의 제목, 모델, 권한 모드를 대화를 만드는 한 번의 호출로 넘긴다. 앱이 쓸 수 없는 모델이면 대화를 만들지 않고 실패한다
- `session/new`는 대화를 만든 직후에, `session/load`는 매번(이 브리지가 이미 연 대화여도) 에디터가 넘긴 `mcpServers`를 앱에 넘겨 그 대화에 붙인다(`attachServers`, 2026-12-06 결정). 에디터의 항목에는 열 때마다 바뀌는 짧은 토큰이 들어 있어서, 목록은 매번 통째로 바뀐다. stdio와 HTTP 항목만 넘기고 SSE와 ACP 전송 항목은 뺀다. 에디터가 initialize의 `clientCapabilities._meta["context-agent"].ownMcpServers`로 이름을 밝힌 서버(t3code 포크의 `t3-code`)에는 `own`을 붙인다. 앱은 그 서버의 도구를 `supervised`에서만 묻는다(`../mcp/README.md`). 넘기지 못하면 실패 이름만 로그에 남기고 대화는 연다
- `session/new`, `session/load`, `session/fork`는 MCP 서버를 붙인 뒤, `_meta["context-agent"].disabledSkills`가 있으면 그 이름들을 대화의 끈 skill로 앱에 넘긴다(`turnOffSkills`, decisions.md "t3code의 skill 목록과 끄기를 엔진 skill에 잇는다 (2026-12-07)"). 목록은 매번 통째로 바뀌고 빈 목록은 끄기를 모두 푼다. 필드가 없으면 그대로 둔다. 넘기지 못하면 실패 이름만 로그에 남기고 대화는 연다
- `session/load`는 저장된 대화를 처음부터 끝까지 다시 보낸다(`savedMessages`). 앱은 한 페이지에 최신 메시지를 `maxPageSize`(500)개까지 주므로 `older`가 없을 때까지 앞 페이지를 읽어 오래된 순으로 잇는다. t3code 포크는 이 재생으로 앱에서 만든 대화를 스레드로 가져오므로, 최신 페이지만 보내면 긴 대화의 앞부분이 빠진다
- 브리지는 `mcpCapabilities`를 알리지 않는다. 그래서 에디터는 stdio 서버만 넘긴다
- 브리지는 `sessionCapabilities.fork._meta["context-agent"].forksFromTurn`을 알린다. prompt의 메시지마다 앱이 저장한 메시지 id를 `session_info_update`의 `_meta["context-agent"].userMessageId`로 알린다(run이 시작된 뒤, 조종하러 들어간 메시지, 앱이 스스로 시작한 run에 남긴 메시지). `session/fork`는 `_meta["context-agent"].throughMessageId`의 메시지까지 앱에 갈라 달라고 하고(`forkSession`, 없으면 전체), 에디터의 cwd를 새 대화의 폴더로 준다. 그 뒤는 `session/new`와 같이 MCP 서버를 붙이고 대화를 열고 명령, 모드, 모델을 알린다. 그 메시지가 없으면 `fork_point_missing`의 설명으로 거절한다(docs/decisions.md "대화를 고른 지점에서 갈라 새 대화로 잇는다")
- 에디터 연결이 끊기면 이 브리지가 연 대화의 MCP 서버 목록을 지운다(빈 목록을 넘긴다). 에디터가 곧 토큰을 버리기 때문이다. 앱에 닿지 못하면 그냥 둔다
- 브리지는 앱 주소에서 누가 답하는지를 `/api/version`으로 가린다(`addressAnswer`). 그 버전을 답하거나 자기 오류 본문(`{error}`)으로 거절하면 앱, 연결이 안 되면 없음, 그 밖의 답(Vite 프로젝트의 페이지나 맨 404 등)은 다른 서버다. 없을 때만 앱을 띄우고, 다른 서버가 답하면 앱이 그 옆에 뜰 수 없으니 `app_address_taken`으로 거절한다. 기본 포트 5173이 Vite의 기본 포트와 같아서 생긴 규칙이다
- 브리지가 앱을 띄울 때(`app-launch.ts`의 `appEnvironment`) 에디터가 브리지 환경에 넣은 thread 값(`T3CODE_THREAD_ID`와 `T3_ACP_MCP_`로 시작하는 이름 전부)을 빼고 나머지 환경만 넘긴다. 앱은 모든 대화를 맡고 그 thread보다 오래 살기 때문이다
- `session/new`와 `session/load`는 권한 모드 넷(`supervised`, `ask`, `auto`, `full`)을 ACP session mode로 알리고, `session/set_mode`는 그 대화의 권한 모드를 바꾼다. 바뀐 모드는 다음 run부터 적용된다
- `session/new`와 `session/load`는 앱이 돌릴 수 있는 모델을 `configOptions`로 알린다(Zed 같은 ACP 클라이언트용). 목록은 각 구독 provider의 `/api/models?provider=…`와, `/api/accounts?provider=openai-compatible`의 endpoint마다 `/api/models?provider=openai-compatible&account=…`다(t3code 포크의 `fetchEngineModels`와 같다). 지금 값은 대화의 모델, 없으면 앱이 고른 모델이다. 목록 요청은 하나에 `catalogWaitMs`(5초)까지만 기다리고, 실패하거나 늦은 목록은 뺀다. 목록은 세션을 열 때 함께 시작하고, 나머지 일이 끝난 뒤 `catalogGraceMs`(300ms) 안에 준비되면 답에 싣고 아니면 준비된 뒤 `config_option_update`로 보낸다. 그래서 응답하지 않는 endpoint가 세션 열기를 늦추지 않는다. 목록이 `session/new`를 실패시키지 않는다. 지금 모델을 모르면 option을 보내지 않는다
- `session/set_config_option`은 고른 모델이나 추론 강도를 그 대화의 모델로 저장하고(`POST /api/sessions/:id/model`) 바뀐 option 목록으로 답한다. 다른 모델로 바꾸면 그 모델의 기본 추론 강도를 고른다. 추론 강도 option의 id는 t3code 포크의 `effort`와 다르게 둔다. 포크는 모델을 HTTP로 스스로 바꾸므로(`applyModelSelection`, `switchesModelItself`) 이 option을 쓰지 않고, 같은 id면 자기 effort 선택을 이 option으로도 보낸다
- 브리지는 명령 목록(`goal`, `execute`, `chat`, `compact`, `board`, `image`)을 알린다. 그 명령으로 시작하는 prompt는 모델에 보내지 않고 앱의 동작으로 옮긴다. `/goal <글>`만 글을 사용자 메시지로 보낸다. 그 밖의 `/…`는 글 그대로 보낸다. 앞의 공백은 무시한다. `/goal --stage [글]`은 chat이나 planning의 대화를 `stageOnly`인 Goal로 옮겨(Move goal, `stageOnly: true`) 준비된 Plan이 검토를 기다리게 하고, 글이 있으면 사용자 메시지로 보낸다
- 명령이 아닌 prompt에 `$`가 있으면, 대화의 run이 보는 skill 목록(`sessionSkills`, 끈 skill은 빠진다)에서 글이 부른 skill을 찾아 `withNamedSkillsRead`로 읽기 줄을 앞에 붙여 보낸다. t3code의 `$` 메뉴가 고른 skill을 글에 `$<이름>`으로 넣기 때문이다. 앱 페이지의 `/skill`과 같이 그 줄도 사용자 말로 저장된다. 목록을 읽지 못하면 로그를 남기고 글 그대로 보낸다
- `/board`는 대화의 Goal 보드를 모델 없이 보고 고친다(`docs/decisions.md` "t3code 보드 패널(4단계)의 동작을 정한다"의 6, "보드 편집 도구가 웹 보드의 일을 모두 한다"). 낱말이 없으면 묶음별 도움말이다. 낱말은 다음과 같다.
  - 보기: `show [카드]`(보드 글: Plan 상태, 카드, 판단을 기다리는 것과 고를 답, 칸반 보드의 루프·결과·대상 브랜치·기다리는 Goal. 카드를 적으면 그 카드의 설명, 완료 조건, 기다리는 카드, 계약, 판단), `goals`(프로젝트의 열린 Plan을 Goal 순서로, 대화 id 앞 여덟 글자와 함께)
  - 카드: `add <제목>`(다음 줄부터 설명), `edit <카드> [새 제목]`(다음 줄이 있으면 설명도), `criteria <카드>`(다음 줄부터 한 줄에 하나, 앞의 `-`·`*`는 뺌, 없으면 모두 지움), `depends <카드> [카드…]`(없으면 기다리지 않음), `move <카드> <자리 카드>`, `hold`, `release`, `requeue`, `approve`, `cancel`, `transfer <카드> <대화>`
  - 판단: `answer <카드|goal> <답>`
  - Plan과 보드: `close`, `start`, `restart`, `recheck`, `retarget`, `wait <대화>`, `unwait <대화>`, `order <대화|last>`
  - 카드는 보드 글의 `#번호`나 카드 id로, 대화는 대화 id나 그 앞 네 글자 이상으로 가리킨다. 모르는 낱말이나 빠진 인자는 쓰는 법과 함께 도움말로 답한다. 앱의 거절은 코드마다 쉬운 말로 옮기고, 옮길 말이 없는 코드는 "요청이 거절됐습니다: <코드>"로 답한다. 경계, 위험, 필요한 근거, 사람 판단 같은 카드 계약의 나머지는 `/board`로 고치지 않고 엔진 MCP 창구의 `edit`으로 고친다
- `/image <설명>`은 앱 페이지의 이미지 생성처럼 설명 그대로 유료 이미지를 만든다(`docs/decisions.md` "t3code에서 `/image`로 이미지를 만든다"). 브리지는 먼저 `이미지 생성` 도구 호출(kind `other`, `rawInput: {prompt}`)을 알리고, 같은 호출로 유료 실행을 묻는다(`allow` "만들기", `reject` "취소"). 허용하면 `POST /api/sessions/:id/images`를 `approved: true`로 부른다. 대화의 모델이 이미지 공급자와 달라 앱이 `image_approval_required`+`cross_provider`와 `approval`로 거절하면 한 번 더 묻는다(`allow` "이번만 허용"은 그 `approval`을 돌려보내고, `always` "항상 허용"은 `POST /api/settings/image`의 `cross_provider_media`를 `always`로 바꾼 뒤 다시 부르고, `reject`는 만들지 않는다). 만든 이미지는 호출을 `completed`(`rawOutput: {savedPath, model, estimatedCostUsd?}`)로 끝내고, 답에 모델과 예상 비용, 그리고 앱이 저장한 파일을 `![](<절대 경로>)`로 쓴다. t3code가 Codex가 만든 이미지를 답에 붙이는 방식이라 같은 기계의 에디터가 대화 안에 그림을 보인다. 앱의 거절은 사유마다 바꿀 설정을 말하고(`consent_disabled`, `context_denied`, `no_direct_route` 등) 호출을 `failed`로 끝낸다. 설명이 없으면 쓰는 법만 답한다. 기다리는 동안 turn이 멈추면 요청을 거두고 prompt는 `cancelled`로 끝난다
- prompt가 열려 있지 않을 때 앱이 시작한 run은 브리지가 따라 읽어 에디터에 보낸다(`watchRuns`). prompt가 오면 그 중계가 자리를 넘긴다(`claimTurn`). 중계가 에디터에 승인을 묻는 중이면, 에디터가 답하고 그 답으로 run을 다시 시작한 뒤에 넘긴다. 에디터는 답하기 전까지 물음을 보이고 있고, 답을 보내지 않고 넘기면 run이 이미 답한 승인을 다시 기다리기 때문이다
- 브리지는 대화마다 run을 에디터에 어디까지 보냈는지 적어 둔다(`BridgeSession.relayed`): 마지막으로 보낸 이벤트의 id와, 그 run의 스트림을 끝까지 읽었는지다. 이벤트 하나를 보내는 일과 그 기록은 자리 넘김이 끼어들지 못하는 한 단계다. 중계가 자리를 넘겼거나 스트림이 끊겨 끝까지 읽지 못한 run은, 다음에 run을 읽는 쪽(넘겨받은 prompt든 다음 중계든)이 다른 run의 이벤트를 보내거나 기다리는 승인을 묻기 전에 그 나머지를 앱의 run 로그에서 이어 읽어 보낸다(`beginRead`, `readRest`). 그 run은 이미 끝났다(앱은 run을 하나씩 돌린다). 그래서 prompt가 넘겨받는 사이에 끝난 run도 빠지거나 두 번 가지 않고 prompt의 답보다 먼저 닿는다. 중계가 따라 읽기를 끝까지 하지 못한 채 끝난 run은 다음 중계가 이어 읽는다. 나머지에 든 실패(`RUN_ERROR`)는 그것을 읽은 prompt의 실패로 삼지 않는다. 중계가 시작을 본 도구 호출은 넘겨받은 turn으로 옮겨 가서, 나머지에 온 결과도 제목과 diff를 갖는다. 앱이 그 run을 다시 내주기를 거절하면(로그가 없거나 읽을 수 없으면) 받은 데까지로 두고 다시 묻지 않는다
- 이런 run이 승인을 기다리며 멈추면, 브리지는 prompt 밖에서도 권한 요청에 답하는 에디터에만 그 자리에서 묻고(`answered`), 답으로 다시 시작한 run도 이어서 따라 읽는다. 에디터는 initialize의 `clientCapabilities._meta["context-agent"].answersPermissionOutsidePrompt: true`로 이를 알린다(t3code 포크가 알린다). 알리지 않은 에디터에는 묻지 않고 승인은 앱에 남는다. Zed 같은 에디터는 prompt 안에서만 권한 요청을 받기 때문이다
- 앱은 Goal의 run이 승인을 기다리는 동안 새 turn을 `approval_pending`으로 거절한다. 그러면 prompt는 대화의 최근 메시지 한 개(`GET /api/sessions/:id/messages?limit=1`)의 `interrupts`에서 기다리는 승인을 읽어 그 prompt 안에서 먼저 묻고, 답으로 다시 시작한 run이 끝난 뒤 메시지를 보낸다(`answerWaiting`). 앱이 기다리는 승인을 내놓지 않으면 원래 거절로 실패한다. 그 사이 다른 클라이언트가 먼저 답했으면(`approval_not_pending`) 그대로 메시지를 보낸다
- 승인을 묻는 동안 turn이 멈추면(`session/cancel`) 브리지는 답으로 run을 다시 시작하지 않는다. 사용자가 멈췄으므로 run은 승인을 기다리는 채로 남고, 다음 prompt가 다시 묻는다
- 따라 읽는 run은 에디터에서 prompt 없는 turn이 된다. 그래서 브리지는 그 run을 따라 읽기 시작할 때 ACP 확장 알림 `_context-agent/work`(`{ sessionId, state: "running" }`)를 보내고, 따라 읽기가 끝나면 어떻게 끝났든(완료, 실패, 취소, 따라 읽기 실패) `state: "idle"`을 보낸다. 중계가 승인을 물었으면 답으로 다시 시작한 run까지 같은 turn이고, `idle`은 그 마지막 run이 끝난 뒤에 보낸다. prompt가 자리를 넘겨받았으면 `idle`을 보내지 않는다. 그 turn은 넘겨받은 prompt의 답이 끝낸다. prompt의 run은 알리지 않는다. prompt의 답이 turn을 끝내고, t3code 포크는 `idle`을 받으면 turn을 완료로 끝내므로 승인을 묻거나 실패를 답하기 전에 끝내 버리기 때문이다
- 브리지는 연 대화마다 앱의 변경 이벤트(SSE)를 따라간다(`followChanges`). 대화의 스트림(`GET /api/sessions/:id/events`)의 `run-state`면 Goal과 Plan을, `subagents`면 일하는 에이전트를, 프로젝트의 스트림(`GET /api/projects/:id/events`)의 `sessions`면 대화 이름을 앱에서 다시 읽어 바뀐 것만 알린다. 그래서 앱이나 보드가 바꾼 것이 prompt가 열려 있을 때도 바로 닿는다. 두 스트림의 `ready`도 다시 읽게 한다(스트림이 없던 동안 바뀌었을 수 있다). 이벤트는 `changeWindowMs`(300ms) 동안 모아 한 번 읽는다. 둘 중 하나가 끝나거나 실패하거나 `changeSilenceMs`(45초) 동안 heartbeat도 없으면 `changeReconnectMs`(5초) 뒤 둘 다 다시 연다. 에디터 연결이 닫히면 그만 따라간다. 처음 연결은 세션을 연 요청에 답한 뒤(1.5초 뒤)다
- 대화에서 지금 일하는 에이전트(보드의 카드 작업·검증·병합 에이전트와 run이 띄운 서브에이전트)는 ACP 확장 알림 `_context-agent/agents`(`{ sessionId, agents: [{ id, title }] }`)로 알린다(`reportAgents`). 목록은 `GET /api/sessions/:id/subagents/status`에서 `running`인 것만 골라 통째로 보내고, 바뀌었을 때만 보낸다. 빈 목록은 일하는 에이전트가 없다는 뜻이고, 처음에는 없다고 본다. 변경 스트림을 열 때마다 한 번 읽는다. 스트림이 없던 동안이나 세션을 열기 전에 일을 시작한 에이전트도 알리기 위해서다. 제목은 보드 에이전트면 하는 일과 카드 제목("카드 작업: <카드 제목>"), 카드가 없으면 하는 일만이다. 채팅의 에이전트는 승인 요청과 같은 이름("서브에이전트 <이름>", "일회성 서브에이전트")이다. t3code 포크는 이 목록을 대화의 백그라운드 에이전트로 보인다(`docs/t3code-front-design.md`)
- prompt가 열려 있지 않을 때 온 `session/cancel`은 에디터가 일하는 에이전트를 멈춘 것이다. 브리지는 앱의 멈춤(`POST /api/sessions/:id/cancel`)을 그대로 부른다. 앱은 채팅의 멈춤 버튼과 같이 보드를 멈추고, 카드와 서브에이전트를 멈춘다. 멈출 것이 없다는 거절(`no_running_run`)은 조용히 넘기고, 다른 거절은 로그로만 남긴다
- 대화의 상태나 이름을 앱에서 읽고 에디터에 알리는 일은 대화마다 한 번에 하나씩 한다(`BridgeSession.telling`). 그래야 먼저 읽은 것이 나중에 읽은 것 뒤에 알려지지 않는다. 앱이 시작한 run을 찾으려고 1.5초마다 읽는 상태도 같은 잠금 안에서 Goal을 알린다
- 앱이 답하는 중에 온 prompt는 대기열에 들어간다. prompt는 그 메시지를 읽은 run이 끝날 때까지 열려 있다(`followLeftMessage`)
- 브리지는 세션 lease를 잡지 않는다. 같은 대화에 에디터 연결을 여럿 받고, 요청은 어느 연결이 보냈는지를 싣지 않는다(브라우저 탭과 같은 규칙)
- 보안: 프로젝트 등록은 file 도구가 닿는 범위를 넓히므로 웹 페이지만 한다. 등록되지 않은 root면 브리지는 `ProjectNotRegistered`로 거절한다
- 보안: `acp.RequestError`, `AppRequestFailed`, `EditorRequestRefused`가 아닌 오류는 URL이나 자격 증명을 담을 수 있다. 그래서 `SecretRedactor.shownDetail`로 가린 뒤 `run_failed`로 보낸다. `RunFailed.detail`도 가린 텍스트다
- 한 세션에는 진행 중 turn이 하나만 있다(`BridgeSession.turn: Ref<Option<PromptTurn>>`). turn은 세션을 놓을 때 `ended`를 완료한다
- 다른 prompt의 turn이 진행 중일 때 온 prompt는 그 run을 조종한다(t3code의 prompt steering). 메시지를 `interrupt`로 앱의 대기열에 넣어 쓰고 있던 답을 끊고(도구 호출이 시작됐으면 다음 도구 경계에서 읽힌다), 앞 prompt가 끝나면 turn을 이어받아 그 메시지를 읽은 run이 끝날 때까지 열려 있다(`awaitTurn`, `followLeftMessage`). 앞 prompt는 자기 run이 끝날 때 `end_turn`으로 답한다. 앞 prompt의 멈춤은 이어받고, 메시지가 들어간 run의 실패도 이어받는다. 앞 prompt가 두 run 사이에 있어 대기열이 받지 않으면(`not_running`) 앞 prompt가 끝난 뒤 보통 prompt로 보낸다. 명령은 turn을 이어받은 뒤에 실행한다. initialize의 `agentCapabilities._meta["context-agent"].steersWithPrompt: true`로 이를 알린다
- prompt가 앱의 대기열에 남긴 메시지(조종하는 `interrupt`든, 앱이 답하는 중에 남긴 `wake`든)를 어느 run도 읽지 않은 채 prompt가 끝나면, 브리지가 그 메시지를 대기열에서 뺀다(`withdrawUnread`, `remove`). 메시지를 받을 run이 실패하거나 멈추면 앱은 그 메시지를 사용자가 확인할 때까지 held로 둔다(R03: 멈춤이나 실패 뒤에는 저절로 보내지 않는다). 에디터에는 확인할 방법이 없고, held 메시지는 뒤에 남은 메시지까지 막는다. 에디터는 그 prompt가 실패하거나 취소됐다고 들었으므로 메시지도 함께 거둔다. run이 이미 읽었거나(`queue_delivered`) 다음 turn이 가져가는 중이거나(`queue_reserved`) 이미 없으면(`queue_not_found`) 그대로 둔다
- 앱에 닿지 못하면 `status 0`, `code "unreachable"`, `TransportFailed`다. 앱의 오류 본문 `{error}`는 code로 쓴다. 응답이 스키마에 맞지 않으면 `unexpected_response`, `InvalidResponse`다
- `request`는 호출자 `init.signal`과 소유 fiber의 `Effect.abortSignal`을 `AbortSignal.any`로 합치고, `Effect.scoped`로 실행한다. fiber를 중단하면 fetch도 취소된다
- session update 알림(`client.notify`)은 기다리지 않는다. 실행은 알림 전송을 기다리지 않는다(주석)
- 에디터로 보내는 도구 출력은 `maxToolOutput = 4_000`자에서 자른다
- 파일을 바꾸는 도구 호출(`write_file`, `edit_file`, `delete_file`)은 인자가 다 오면(`in_progress`) 바뀔 모습을, 성공하면(`completed`) 바뀐 모습을 ACP `diff`로 보낸다. `path`는 절대 경로이고 `oldText`와 `newText`는 파일 전체다. 그래야 t3code가 hunk에 맞는 줄 번호를 붙인다(t3code는 v1 diff의 조각을 1번 줄부터 센다). 성공한 호출에는 결과 글 대신 diff만 싣는다. 증명되지 않는 diff는 보내지 않고 결과 글을 보낸다(`provenDiff`)
- 파일을 바꾸는 kind(`edit`, `delete`, `move`)의 호출이 실패하거나 거부되면 diff 없이 실패 글을 content로 보내고, 그 실패(`{ error, cause?, detail? }`)를 `rawOutput`으로도 보낸다. t3code는 이런 호출에 `rawOutput`이 없으면 content의 글을 그 호출의 patch로 읽어 diff 창에 "Unsupported diff format"과 함께 보인다. `rawOutput`이 있으면 거기서 글을 찾는데, 실패의 키에는 t3code가 읽는 글 키가 없다. 실패는 `failed` 상태와 content의 글로 보인다
- diff에 쓰는 파일은 대화의 폴더 안, 1 MiB 이하, UTF-8 글만 읽는다. 글은 모델이 읽는 것과 같게 `SecretRedactor.redactText`로 비밀을 가린 뒤 보낸다. 승인 요청에는 지금 파일로 만든 diff를 글 블록 앞에 싣는다(대화 자신의 호출만. 서브에이전트와 외부 에이전트의 호출에는 싣지 않는다)
- `tool-view.ts` 표에서 예전 도구 이름 `run_shell`, `save_shell_skill`, `message_subagent`를 지우지 않는다. 기록된 과거 호출을 다시 보여 줄 때 쓰인다(주석)
- `SdkStreams`의 `write`는 Effect sink의 backpressure를 기다린다. `close`와 `abort`는 모두 `closeOutput`을 실행한다. Web stream reader/writer는 ACP SDK가 갖는다
- `askedCall`은 `Match.discriminatorsExhaustive("reason")`으로 `tool_call`과 `permission_review`를 모두 다룬다. 새 interrupt reason을 추가하면 이 매치를 갱신해야 한다

## Side Effects

- 네트워크: `fetch`로 앱 HTTP API를 부른다. 경로는 `GET /api/auth`, `GET /api/accounts?provider=openai|anthropic`, `POST /api/accounts`(로그인의 `add`, `cancel`), `GET /api/projects`, `POST /api/sessions`, `POST /api/sessions/:id/mcp-servers`, `GET /api/sessions/:id`, `GET /api/models?provider=…[&account=…]`, `GET /api/accounts?provider=openai-compatible`, `POST /api/sessions/:id/model`, `GET`/`POST /api/sessions/:id/queue`(대기열; `delivery`는 앱이 답하는 중에 온 prompt면 `wake`, 조종하는 prompt면 `interrupt`), `POST /api/sessions/:id/queue/:message`(읽히지 않은 메시지 거두기, `{"_tag":"remove"}`), `GET`·`POST /api/sessions/:id/board`, `GET`·`POST /api/sessions/:id/kanban`, `GET /api/sessions/:id/decisions`, `POST /api/sessions/:id/decisions/:requestId`, `GET /api/projects/:id/boards`, `POST /api/projects/:id/kanban`(`/board` 명령), `POST /api/sessions/:id/images`·`POST /api/settings/image`(`/image` 명령), `POST /api/sessions/:id/cancel`, `GET /api/sessions/:id/approvals`, `POST /api/sessions/:id/approvals/:approvalId`, `GET /api/sessions/:id/subagents/status`
- 네트워크: `agent-bridge.ts`는 `FetchHttpClient`, `HttpApiClient`, `ChatApi`를 import해 앱 chat API에 run, resume, 메시지 페이지를 요청한다. 같은 방식으로 `EventsGroup`의 변경 스트림 `GET /api/sessions/:id/events`와 `GET /api/projects/:id/events`를 연 대화마다 열어 둔다
- ACP 연결: `turn.client.notify(acp.methods.client.session.update, …)`로 에디터에 session update를 보낸다. 에디터에 권한 요청(`RequestPermissionResponse`)도 한다. 그렇다고 알린 에디터에는 prompt 밖에서 따라 읽는 run의 승인도 묻는다. prompt 밖에서 따라 읽는 run의 시작과 끝은 확장 알림 `_context-agent/work`로, 일하는 에이전트 목록은 `_context-agent/agents`로 보낸다
- 파일 시스템: 파일을 바꾸는 도구 호출의 대상 파일을 인자가 다 왔을 때, 결과가 왔을 때, 승인을 물을 때 읽는다(`stat`, `readFile`, `Digest`로 sha256). 쓰지는 않는다
- 승인 요청(`askEditor`)은 `ConversationToolApprovals`(`tool-approvals.ts`, `createConversationToolApprovals`)가 대화의 `BridgeSession.toolApprovals`에서 한 번에 하나씩 직렬화해 결정하고, 실제로 에디터에 물을 때는 제목과 `rawInput` 말고도 `toolCall.content`에 글 블록 하나를 싣는다(`approvalDetail`). 선택지는 "이번 한 번 허용"(`allow_once`), "이 대화에서 항상 허용"(`allow_always`, 같은 대화의 엔진 도구 이름을 기억해 다시 묻지 않으며 `session/set_mode`가 모드를 바꾸면 `toolApprovals.reset`으로 비운다. 단 외부 에이전트가 넘긴 요청은 `allow_once`와 `reject_once`만 보인다), "거부"(`reject_once`)다. 글 블록 차례로: `run_command`와 `save_code_skill`의 sh 프로그램이면 스크립트 본문, 그 스크립트가 사용자 권한으로 돌며 프로젝트 밖의 파일과 네트워크에도 닿을 수 있다는 안내, 권한 검토가 물은 것이면 "묻는 이유: …". 실을 것이 없으면 `content`를 보내지 않는다
- 타이머/fiber: prompt 중에는 서브에이전트·외부 에이전트 승인을 1.5초 주기(`relayPollMs`)로 확인한다
- 타이머/fiber: `authenticate`는 로그인이 끝날 때까지 1초 주기(`loginPollMs`)로 `GET /api/accounts?provider=…`를 읽는다
- child process: `authenticate`가 로그인 페이지를 이 컴퓨터의 브라우저로 연다(`openInBrowser`, detached)
- 타이머/fiber: 연 대화마다 변경 스트림을 따라가는 fiber가 하나 있다. 끊기면 5초 뒤 다시 연결하고, 에디터 연결이 닫히면(`disconnected`) 멈춘다
- 메모리 상태: `Ref<HashMap<string, BridgeSession>>`에 세션 목록을 둔다. turn마다 `args`, `cancelled`, `failure` Ref가 있다
- 파일 시스템: `FileSystem.FileSystem`(`NodeFileSystem`)으로 에디터 cwd 폴더가 있는지 확인한다(`FolderNotFound` 거절)
- 암호: `SecureRandom.SecureRandom`(`NodeCrypto`)로 run ID, 메시지 ID 같은 난수 ID를 만든다
- 스트림: `SdkStreams`가 Effect `Stream`을 `ReadableStream`으로, Effect `Sink`를 `WritableStream`으로 바꾸고 각 write를 `Effect.runPromiseWith`로 실행한다

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
