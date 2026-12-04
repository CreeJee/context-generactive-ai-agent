# 프로젝트 목표

세션이 달라져도 모든 맥락을 기억하는 에이전트를 만듭니다.

## Used Libraries

- UI & style: tailwind, cn, cva, shadcn, @ui-sdk/react·@ui-sdk/core (0.1.0-beta.23, exact pin)
- AI: Effect AI (`effect/ai`), 채팅은 `memory-agent/chat-api`의 Effect `HttpApi`
- Router: React Router Framework mode

lint와 format은 vite+ 가이드라인을 따르세요.
UI는 기본적으로 shadcn 흐름을 유지하고, 필요한 컴포넌트는 shadcn mcp로 추가하세요. 단, 아래 전환 범위의 컴포넌트는 이 지침을 따른다.

## ui-sdk 전환 범위(2단계: 1:1 대응 22개 + 완료된 채팅 도메인 5개)

shadcn→ui-sdk 전환은 단계로 진행한다.

- 1단계(완료): 채팅 도메인 5개(message, bubble, trace, code-block, message-scroller)를 @ui-sdk/react·@ui-sdk/core 기반으로 다시 만들었다.
- 2단계(이 범위): apps/agent/app/components/ui의 1:1 대응 22개(button, input, textarea, switch, select, combobox, command, dialog, alert-dialog, dropdown-menu, tabs, tooltip, hover-card, popover, collapsible, toggle, field, label, separator, scroll-area, progress, sheet)를 @ui-sdk/react 배포 컴포넌트로 교체한다. dropdown-menu→Menu, sheet→Drawer처럼 이름만 다른 대응을 포함한다. 그 22개 파일에서는 @shadcn/react와 @base-ui/react 의존을 없앤다. 공개 API는 가능한 유지하고, 바꿀 수밖에 없는 변경만 docs/decisions.md에 날짜와 함께 기록하고 사용자에게 보고한다. components 디렉터리의 '하위 디렉터리·barrel 없음' 관례를 유지한다.
- 아직 전환 대상이 아니다: 부분 대응 6개(toggle-group, button-group, attachment, prompt-input, input-group, sidebar), 레이아웃·장식 10개(badge, alert, card, empty, item, data-list, kbd, marker, skeleton, spinner), 신규 컴포넌트 추가. 이들은 shadcn(@shadcn/react·@base-ui/react) 흐름을 그대로 유지한다.

전환 대상 컴포넌트는 @ui-sdk/react 배포 컴포넌트를 쓴다.

- ui-sdk 스킬은 `.agents/skills/ui-sdk/SKILL.md`와 그 references 8종을 참고하고, 실제 API는 설치된 버전의 문서(`node_modules/@ui-sdk/react/docs/llms.txt` 등)를 따른다. 코드는 엔트리(`@ui-sdk/react/<component>`)에서 임포트하며 `@ui-sdk/core/internal/*`을 직접 임포트하지 않는다.
- 기존 동작과 data-slot 관례·README Invariants의 컴포넌트 간 의존 방향(README.md의 Invariants 절)은 유지한다.
- 기존 저장소 규칙을 유지한다: Tailwind 임의 값 금지(app.css 토큰과 README의 기존 치환 표 따름, no-arbitrary-values), 테스트는 타입으로 확인되지 않는 동작만 추가한다.

## 서버 측 코드: Effect-First

API route의 loader/action, 서버 런타임 연결 및 개발·패키징 scripts 등 서버 측 코드는 현재와 이후의 구현·수리·리팩터링에서도 Effect 기반으로 작성한다. 이 규칙은 React UI 구현에 적용하지 않는다.

- 서비스·의존성은 `Context`/`Layer`, 타입 오류·입력 검증은 Effect 오류 모델/`Schema`, 자원 수명은 `Scope`/`acquireRelease`, 동시성·취소는 Fiber/interruption으로 모델링한다.
- React Router·Node·SDK의 Promise/콜백 인터페이스는 경계에서만 변환한다. 명령형 내부 로직을 겉으로만 Effect로 감싸거나 수동 정리·타이머 흐름을 늘리지 않는다.
- 순수 계산은 순수 함수로 유지할 수 있다. 낮은 수준의 상호운용 경계와 남은 미전환 범위는 검토 근거에 명시하고 기존 안전 gate를 유지한다.
- Effect 작성 전 설치된 `node_modules/effect/AGENTS.md`를 전체 읽고, 관련 링크와 필요한 `node_modules/effect/src` API를 확인한다.
- `server/` 내부의 구체적인 적용 지침은 `server/AGENTS.md`를 따른다.
