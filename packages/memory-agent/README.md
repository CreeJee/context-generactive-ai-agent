# memory-agent

엔진의 로직이다. 대화와 run, Goal과 그 보드, 프로젝트 메모리와 위키가 여기에 있다. Node에서만 돌고, `apps/agent`가 HTTP API와 실행 파일로 내놓는다. 브라우저 코드는 `memory-agent/engine-api`(API 계약)만 가져다 쓴다.

폴더의 규칙은 `src/<폴더>/README.md`에, 구현 하나에만 걸리는 이유는 그 코드의 주석에 있다. README가 없는 폴더는 주석이 전부다. 여러 모듈이 함께 지키는 결정은 [결정 기록](../../docs/decisions.md)에, 말의 뜻은 [어휘](../../docs/vocabulary.md)에 있다.

## 조립

- `src/layers.ts`의 `memoryAgentLayer`가 저장 폴더 하나 위에 모든 서비스를 조립한다. 한 층은 아래층에만 의존한다. 서비스를 더할 때 위층을 부르게 되면 층이 잘못된 것이다.
- `src/index.ts`는 `apps/agent`가 쓰는 것만 내보낸다. 이 패키지의 코드와 테스트는 정의한 파일에서 바로 가져온다.
- 화면에 보이는 글은 `@lingui/core/runtime-macro`의 `msg`로 쓰고 `i18n._(…)`로 푼다. 서버 코드는 빌드하지 않고도 돌아야 해서, 빌드 때 글을 바꾸는 Lingui 매크로를 쓸 수 없다.

## 실행 파일에서 달라지는 것

실행 파일(Node SEA)은 디스크의 파일을 `import()`하지 못한다. 저장소에서만 돌려 보면 드러나지 않으므로 아래를 지킨다.

- 네이티브 패키지는 정적으로 import하지 않고 `runtime/resources.ts`의 `requireRuntime`으로 불러온다. 실행 파일은 이 패키지들을 따로 풀어 둔 폴더에서 찾는다.
- worker thread의 스크립트는 `runtimeWorker`로 찾는다. 새 worker는 `package.json`의 `exports`와 실행 파일의 묶음 목록(`apps/agent/scripts`)에 함께 넣는다.
- 기본 skill(`skills/`)은 `SKILL.md` 하나로 끝나야 한다. 실행 파일에서는 저장 폴더 아래에 풀리는데, 파일 도구는 저장 폴더를 읽지 않아서 옆에 둔 파일을 모델이 볼 수 없다.

## 확인

```bash
vp test                            # 이 패키지의 테스트
vp test bench --dir bench          # 도구 지연 측정
vp run memory-agent#i18n:extract   # 화면 글을 바꾼 뒤 src/locales/ko.po 갱신
```

테스트는 임시 폴더의 실제 SQLite, 검색 색인, 파일 시스템을 쓴다. 코드를 쓸 때의 지침은 [AGENTS.md](./AGENTS.md)에, 에디터와 다른 에이전트와 터미널에서 쓰는 법은 [다른 프로그램에서 쓰기](../../docs/integrations.md)에 있다.
