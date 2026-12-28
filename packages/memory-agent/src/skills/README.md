# skills

## Overview

`packages/memory-agent/src/skills`는 에이전트 스킬(`SKILL.md` 폴더)을 찾아 읽는 계층이다. 모델이 쓰는 도구는 `find_skill`과 `read_skill`이고(`tools/skills.ts`), 스킬의 스크립트는 `run_command`로 돌린다. 모델이 스킬을 저장하는 도구는 없다.

- `skills.ts` `Skills` — 앱 내장(builtin), 사용자 전역(`~/.agents/skills`), 프로젝트(`.agents/skills`) 폴더를 스캔해 카탈로그와 본문을 준다.
- `agent-skills.ts` `AgentSkills` — 앱이 SQLite에 두는 스킬이다. 후보(`skill_candidates`)와, 검토를 통과해 프로젝트의 모든 run이 보는 정식 스킬(`promoted_skills`)을 다룬다.
- `project-skills.ts` `ProjectSkills` — run 하나가 보는 목록을 만든다. builtin·global 스킬, run 폴더에서 git이 커밋한 프로젝트 스킬 폴더(`committed.ts`), 정식 스킬, 그 대화의 후보를 합친다.
- `skill-review.ts` `SkillReviews` — run이 끝나면 사용자 폴더에서 찾은 후보를 검토한다.
- `skill-search.ts` `SkillSearch`, `skill-router.ts` `SkillRouter` — `find_skill`의 검색과, 사용자가 고른 모델이 검색 후보에서 맞는 것을 고르는 단계다.

## Invariants

- 스킬 로드 순서는 builtin, global, project, promoted, candidate다. 이름이 같으면 뒤 scope가 이긴다. 앞의 셋은 `Skills.load`의 `MutableHashMap.fromIterable`가, 뒤의 둘은 `AgentSkills.visible`과 `ProjectSkills.load`가 정한다
- 대화의 편집기가 끈 스킬(`sessions.disabled_skills`)은 그 대화의 run이 보는 목록에서 빠진다. 이름은 대소문자를 가리지 않고 맞춘다. 끈 스킬은 `find_skill`과 `read_skill` 모두에서 없는 스킬이다. 대화 없이 부른 카탈로그(설정 화면)와 다른 대화는 끄기를 보지 않는다(decisions.md "t3code의 skill 목록과 끄기를 엔진 skill에 잇는다 (2026-12-07)")
- 후보는 run이 끝날 때 검토한다. 아직 검토하지 않은 후보만 검증자 역할 모델(비워 두면 그 대화의 모델, 그마저 없으면 선택된 모델의 가장 낮은 effort)에 한 번 묻는다. 답을 읽지 못하거나 모델이 없으면 다음 run 끝에 다시 묻는다
- 정식 스킬의 사본은 사용자 폴더 `.agents/skills/<name>`에 쓴다. 폴더가 없거나 앱이 마지막에 쓴 내용(`copy_sha256`)과 같을 때만 바꾸고, 다른 내용이면 사용자 것으로 보고 그대로 둔다. 앱은 사본을 커밋하지 않는다
- 검토 때 사용자 폴더도 다시 읽는다. 없어진 정식 스킬 사본은 다시 쓴다. 앱이 마지막에 쓴 내용과 다른 사본은 그대로 두고 `edited` 후보로 둔다. HEAD에 커밋되지 않았고 정식 스킬도 아닌 폴더는 다른 에이전트나 사용자가 쓴 `outside` 후보다. 두 후보는 대화가 없어(session_id NULL) 검토를 통과하기 전에는 아무 run도 보지 못한다. 폴더 내용이 바뀌면 이전 후보와 그 검토는 지운다. git이 답하지 못하면 `outside` 후보는 건드리지 않는다. 파일 32개나 256,000바이트를 넘는 폴더는 읽지 않는다
- run이 보는 프로젝트 스킬 폴더는 run 폴더의 HEAD에 커밋된 것뿐이다. 카드 worktree는 커밋에서 갈라지므로, 사용자 폴더에만 있는 폴더를 계획자가 보고 카드가 못 보는 일이 없다. git이 답하지 못하면(git 없음, 저장소 아님, 커밋 없음) 모든 폴더를 센다
- 검색은 부르는 순간의 카탈로그에서 단어 일치와 임베딩 cosine을 합친다. 벡터가 없는 스킬은 background로 임베딩하고 기다리지 않는다. 보드가 띄운 run이 도는 동안에는 임베딩 모델을 부르지 않고 단어로만 견준다. router가 실패하면 검색 결과를 그대로 쓴다
- builtin 스킬 경로는 이 모듈 위치가 아니라 패키지(`runtimeRoot` 또는 `memory-agent/package.json`)로 찾는다. 앱이 이 모듈을 서버 빌드에 번들하기 때문이다
- SKILL.md가 `maxSkillBytes`를 넘거나 디코드한 텍스트가 `maxSkillCharacters`를 넘으면 `too_large`, description이 비면 `no_description`이 된다. 읽기 실패는 조용히 버리지 않고 `unreadable` problem으로 남긴다
- 스캔은 `.`으로 시작하는 폴더를 건너뛴다. 심볼릭 링크는 따라가지 않는다. SKILL.md는 발견 뒤 바꿔치기된 링크를 따르지 않도록 `readFileBytesEffect`로 열고, 크기는 읽기 전과 뒤에 확인한다
- 카탈로그와 `read`는 부를 때마다 디스크에서 스킬 폴더를 다시 나열한다. 사람이 스킬을 언제든 바꿀 수 있기 때문이다. 파일 내용은 파일 도장(device, inode, 크기, 변경·수정 시각)이 같으면 다시 읽지 않는다. 읽지 못한 결과는 기억하지 않는다
- builtin 스킬의 `files`는 항상 빈 배열이다. global과 project 스킬의 files는 SKILL.md와 dotfile을 빼고 정렬한 뒤 최대 100개로 자른다

## Side Effects

- `Skills`: 스킬 폴더를 읽기만 한다
- `ProjectSkills.setDisabled`: `sessions.disabled_skills`를 바꾼다
- `AgentSkills`: `skill_candidates`·`promoted_skills`를 읽고 쓴다. 옛 버전이 대화마다 저장한 후보(`session_id`가 있는 행)는 그 대화에 보여 주기만 하고, 옛 `skill_runs` 행은 읽지 않는다. 승격은 후보 DELETE와 `promoted_skills` UPSERT를 한 트랜잭션으로 한다
- `SkillReviews`: 후보마다 모델 호출 한 번과 `api_usage`의 `skill-review` 기록, 사용자 폴더 `.agents/skills/<name>` 읽기·삭제·쓰기
- `SkillRouter`: 모델 호출 한 번과 `api_usage`의 `skill-routing` 기록
- `committedSkillFolders`: run 폴더에서 `git ls-tree`를 실행한다

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
