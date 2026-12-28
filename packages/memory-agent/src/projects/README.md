# projects

## Overview

`packages/memory-agent/src/projects`는 UI에서 등록한 프로젝트 루트 폴더를 SQLite `projects` 표에 두고 관리하는 `Projects` Effect 서비스(`projects.ts`)와, 프로젝트마다 명령 목록 하나를 두는 `ProjectCommands` 서비스(`commands.ts`)를 담는다. 세션·메모리·권한 grant는 모두 한 프로젝트에 속한다. 이 서비스는 프로젝트 목록 조회, 숨김과 복원, cross-recall 제외, 권한 모드(ask/auto/full) 설정을 맡는다. 루트를 새로 등록하면 파일·셸 도구가 닿는 범위가 넓어지므로, 등록 전에 실경로·디렉터리 여부·저장소 루트와의 겹침을 검사한다.

## Interface

- `Projects` — `Context.Service` 태그(`"memory-agent/projects/projects"`). 메서드는 `list`, `listAll`, `get(id)`, `add(requestedRoot)`, `setHidden(id, hidden)`, `setCrossRecallExcluded(id, excluded)`, `setPermissionMode(id, mode)`
- `Projects.layerNoDeps` — `Layer.effect(Projects, make)`. 필요한 의존성은 `FileSystem`, `Path`, `SecureRandom`, `SqlClient.SqlClient`, `StorageRoot`
- `Projects.layer` — `layerNoDeps`에 `NodeCrypto.layer`, `NodeFileSystem.layer`, `NodePath.layer`를 제공한 layer. `SqlClient`와 `StorageRoot`는 여전히 바깥에서 제공해야 함
- `Project` — 도메인 Schema(`id`, `root`, `name`, `crossRecallExcluded`, `permissionMode`, `createdAt`, `hiddenAt`)와 같은 이름의 타입. `contracts.ts`에 있고 `projects.ts`가 다시 내보낸다
- `PermissionMode` — `Schema.Literals(["ask","auto","full"])`와 타입(`contracts.ts`). ask는 매 호출을 사용자가 승인, auto는 분류기가 허용·질문·차단, full은 승인 없이 즉시 실행
- `FolderPick` — 폴더 선택 창의 답 `picked{root}` | `cancelled` | `unavailable`(`contracts.ts`). 앱의 `folder-picker`가 만들고 앱 API projects group `pick`이 돌려준다. `contracts.ts`는 서버 코드를 import하지 않아 브라우저 번들이 쓴다
- `ProjectRootRejected` — TaggedError. `reason`은 `not_found` | `not_directory` | `overlaps_storage` | `already_registered`
- `ProjectNotFound` — TaggedError(`id`). id로 조회하거나 바꿀 때 행이 없으면 실패
- `ProjectHostFailed` — TaggedError(`root`, `reason: ProjectHostReason`). 호스트 파일시스템이 실패할 때 쓰임
- `ProjectHostReason` — `Schema.TaggedUnion`(`RealPathFailed` | `StatFailed`, 각각 `cause: Schema.Defect()`)
- `ProjectCommands` — `Context.Service` 태그(`"memory-agent/projects/commands/ProjectCommands"`). 프로젝트를 돌리는 명령 줄(테스트, 빌드, lint, typecheck)의 목록이다. 메서드는 `list(projectId)`, `change(projectId, {commands?, remove?})`, `hookFor(projectId)`(목록을 system 프롬프트 끝에 붙이는 `RunHook`), `toolFor(projectId)`(`save_project_commands` 도구). `ProjectCommands.layer`는 `SqlClient`만 필요하다
- `ProjectCommand` — 목록의 한 줄(`command`, `purpose`). 둘 다 한 줄 글이고 `command`는 200자, `purpose`는 120자까지다
- `SaveProjectCommandsInput` / `saveProjectCommandsSpec` — `save_project_commands`의 입력(`commands?`, `remove?`)과 이름·설명
- `maxProjectCommands` — 한 프로젝트가 두는 명령 수의 상한 40
- `projectOfFolder(projects, folder)` / `worktreeRepositoryRoot(folder)` (`folder-project.ts`) — 폴더가 속한 등록 프로젝트를 찾습니다. 폴더를 품는 가장 깊은 root가 먼저이고, 없으면 그 폴더가 git worktree의 꼭대기일 때 저장소 root에 등록된 프로젝트입니다(`.git` 파일의 `gitdir: <저장소>/.git/worktrees/<이름>`을 읽습니다). ACP 브리지와 엔진 MCP 창구가 씁니다. `FileSystem`이 필요합니다
- `projectAtFolder(projects, folder)` (`folder-project.ts`) — root가 그 폴더와 같은 등록 프로젝트를, 없으면 그 폴더가 worktree인 저장소의 root에 등록된 프로젝트를 찾습니다. 폴더를 품는 프로젝트는 찾지 않습니다. ACP 브리지가 연 폴더의 프로젝트를 고를 때와, 앱 API projects group `folderSkills`가 폴더의 skill 목록을 만들 때 씁니다. `FileSystem`이 필요합니다
- `ProjectVocabularyTerms` — `Context.Service` 태그(`"memory-agent/projects/vocabulary-terms/ProjectVocabularyTerms"`). 프로젝트에서 낱말이 무엇을 뜻하는지 적은 목록이다. 대화가 새 낱말과 뜻을 제안하고 사용자가 확인하면 적는다. 그 프로젝트의 뒤 run과 카드 에이전트·검증자가 목록을 읽고 시작한다. 메서드는 `list(projectId)`, `change(projectId, {terms?, remove?})`, `save(projectId, input)`(`save_vocabulary`가 하는 저장. 엔진 MCP도 쓴다), `toolFor(projectId)`(`save_vocabulary` 도구). `ProjectVocabularyTerms.layer`는 `SqlClient`만 필요하다
- `ProjectVocabulary` / `VocabularyConversation` (`project-vocabulary.ts`) — `Context.Service` 태그(`"memory-agent/projects/project-vocabulary/ProjectVocabulary"`). run이 읽는 어휘이다. 저장된 용어와 위키 어휘(그 대화 Goal의 활성 Overlay 포함)을 `Wiki.readProjectVocabulary`가 한 목록으로 준다. `hookFor({projectId, sessionId}, canSaveTerms)`가 사전의 낱말을 쓰고 새 낱말은 확인받아 저장하라는 지시와 목록을 system 프롬프트 끝에 붙인다. `canSaveTerms`는 run이 `save_vocabulary`를 가졌는지다. 저장할 수 없는 run은 사전이 비면 아무것도 받지 않는다. `promptForExternalAgent(projectId)`는 같은 글을 엔진 밖의 에이전트(Claude Code, Codex)에게 준다. 앱 API `GET /api/projects/vocabulary?folder=`가 그 폴더의 프로젝트로 답한다. `read(projectId)`는 Goal의 변경 없이 합친 목록이고, `edit(projectId, ProjectVocabularyCommand)`는 사용자가 설정 화면에서 고친 낱말을 바로 저장한다. 코드 이름이 있는 낱말은 위키에(`user_edit` Overlay를 열어 바로 승격), 없는 낱말은 `ProjectVocabularyTerms`에 두고 다른 쪽에서는 지운다. 없는 낱말은 `VocabularyEntryNotFound`, 이름이 겹치면 `VocabularyEntryTaken`으로 거절한다. `ProjectVocabulary.layer`는 `Wiki`, `Workflows`, `ProjectVocabularyTerms`, `SqlClient`, `SecureRandom`이 필요하다
- `VocabularyTermEntry` / `TermSource` — 목록의 한 줄(`term` 80자, `meaning` 400자, 쓰지 말아야 할 다른 말 `forbiddenSynonyms?` 10개, `source`, `reference` 300자). `source`는 뜻을 찾은 곳(`user` | `code` | `document` | `web`)이다. 추정은 출처가 아니라서 값에 없다. 대소문자만 다른 낱말은 같은 용어다
- `SaveVocabularyInput` / `saveVocabularySpec` — `save_vocabulary`의 입력(`terms?`, `remove?`)과 이름·설명
- `maxVocabularyTerms` — 한 프로젝트가 두는 용어 수의 상한 80
- `listedCoverage(script, commands)` — sh 스크립트의 모든 단계가 목록의 명령으로 시작하면, 그 명령을 적은 문장을 `Option.some`으로 돌려준다. `save_code_skill`이 이것으로 거부한다(`skills/code-skills.ts`)
- 하위 디렉터리 없음

## Invariants

- DB는 `full` 권한 모드를 `permission_mode='auto'`과 `permission_full=1`의 조합으로 저장한다. 행을 읽을 때는 `permission_full===1`이면 `full`로, 아니면 `permission_mode`(ask/auto) 값으로 복원한다. `setPermissionMode`도 같은 매핑을 따른다.
- `cross_recall_excluded`, `permission_full` 컬럼은 0/1 정수다. 행 Schema(`ProjectRow`)는 이 컬럼을 `Schema.Literals([0,1])`로 디코드한다.
- `add` 흐름: `path.resolve`, `fs.realPath`(NotFound이면 `not_found`), `stat`(Directory가 아니면 `not_directory`), 저장소 루트 겹침 검사(`overlaps_storage`), UUIDv4 생성, INSERT 순서로 진행한다.
- `add`는 루트가 저장소 루트를 포함하거나 저장소 루트 안에 있으면 등록을 거부한다. 비교는 정규화한 실경로끼리 `path.relative`로 한다.
- 저장소 루트(`StorageRoot.path`)는 layer를 만들 때 한 번 정규화한다. 경로가 아직 없으면 존재하는 부모까지 올라가 `realPath`를 구한 뒤 남은 basename을 다시 붙인다.
- `projects.root`에는 UNIQUE 충돌 대상이 있어야 한다. INSERT가 `ON CONFLICT(root)`에 의존하기 때문이다. 숨긴 프로젝트를 다시 add하면 `hidden_at`만 NULL로 되돌린다(un-hide). 숨기지 않은 기존 루트를 add하면 RETURNING이 비어 `already_registered`로 실패한다.
- 숨기거나 cross-recall에서 제외한 프로젝트도 메모리를 그대로 가진다. 숨긴 프로젝트는 계속 검색되고, 제외한 프로젝트는 다른 프로젝트에서 검색되지 않는다(R08). `list`는 `hidden_at IS NULL`인 행만, `listAll`은 숨긴 행까지 돌려준다. importer와 앱의 보관한 프로젝트 목록(GET /api/projects?hidden=1)이 쓴다.
- 목록은 `ORDER BY created_at, id` 순서로 정렬된다.
- `id`는 `SecureRandom.uuidV4`, 시각은 `Clock.currentTimeMillis`를 `DateTime.formatIso`로 바꾼 ISO 문자열이다.
- 명령 목록은 메모일 뿐 권한이 아니다(decisions.md "프로젝트가 이미 가진 명령은 목록 하나에 적는다 (2026-11-14)"). 목록에 있는 명령도 `run_command`의 승인을 그대로 거친다. 앱은 작업 실행기를 알지 못하고, 줄이 무엇을 하는지는 모델이 프로젝트 파일이나 실행기에 물어 알아낸다.
- `change`는 `remove`를 먼저 빼고 `commands`를 넣는 한 트랜잭션이다. 이미 있는 `command`는 `purpose`만 바뀌고 자리는 그대로다. 결과가 `maxProjectCommands`를 넘으면 `too_many_commands`로 거부하고 아무것도 바꾸지 않는다. `remove`에 적었지만 목록에 없던 줄은 결과의 `notListed`로 돌려준다.
- 목록 순서는 처음 저장한 순서(`rowid`)다.
- `hookFor`는 목록을 run이 시작할 때 한 번 읽는다. run이 스스로 저장한 변경은 다음 run에 보인다. 그래서 한 run의 system 프롬프트는 처음 요청부터 끝까지 같다. 목록이 비면 프롬프트를 붙이지 않는다.
- 새 프로젝트의 기본값은 `permissionMode: "ask"`, `crossRecallExcluded: false`이고, `name`은 루트의 basename이다(비어 있으면 root 전체).

## Side Effects

- SQLite `projects` 표 읽기: `SELECT * FROM projects`(id 조회, 전체 목록, 숨기지 않은 목록)
- SQLite `projects` 표 쓰기: `INSERT ... ON CONFLICT(root) DO UPDATE SET hidden_at = NULL ... RETURNING *`, `UPDATE`로 `hidden_at`, `cross_recall_excluded`, `permission_mode`/`permission_full` 변경
- 파일시스템 읽기: `fs.realPath`(layer 생성 때 저장소 루트를 정규화하고, add 때 요청 루트를 정규화), `fs.stat`(디렉터리 여부 확인)
- SQLite `project_commands` 표 읽기와 쓰기: `SELECT ... ORDER BY rowid`, `DELETE ... RETURNING`, `INSERT ... ON CONFLICT(project_id, command) DO UPDATE`
- SQLite `project_terms` 표 읽기와 쓰기: `SELECT ... ORDER BY rowid`, `DELETE ... RETURNING`, `INSERT ... ON CONFLICT(project_id, term) DO UPDATE`
- `SecureRandom.uuidV4`로 프로젝트 id 생성
- `Clock.currentTimeMillis`로 `created_at`, `hidden_at` 시각을 읽음

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
