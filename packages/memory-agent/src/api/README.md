# api

채팅의 HTTP 계약(`ChatApi`)과 구현, 채팅 밖의 HTTP 계약(`EngineApi`)을 둔다. `EngineApi`의 핸들러는 `apps/agent/app/.server/api/`에 있다.

- Context Agent 앱은 이 패키지를 import하지 않고 HTTP로만 부른다. 그래서 필드나 거절 code의 이름을 바꿔도 앱의 타입 검사는 알지 못한다. 이름을 바꾸면 앱의 읽는 쪽과 앱이 내려받는 엔진 버전을 같은 릴리스에서 함께 고친다([결정 기록](../../../../docs/decisions.md)).
- 계약 파일(`chat-api.ts`, `engine-api.ts`, `engine-api/`, `refusal.ts`, `no-store.ts`)은 서버 코드를 import하지 않는다. 문제 제보 페이지의 브라우저 번들이 이 파일들을 가져간다.
- 거절 code 하나는 HTTP 상태 하나를 가진다. 예외인 `auth_failed`와 `provider_unavailable`은 함께 싣는 필드로 상태를 가른다.
- 어느 거절에도 맞지 않는 실패는 `logDefect`로 남기고 500으로 답한다. 조용히 다른 code로 바꾸지 않는다.
- 대화를 바꾸는 엔드포인트에는 `SameSite`를 붙인다. 로컬 서버에는 로그인이 없으므로, 다른 사이트가 연 페이지의 요청은 이 검사가 막는다.
- 대화의 원본은 서버에 있다. 실행 요청에는 새 사용자 메시지만 싣고, 클라이언트가 보낸 도구나 상태는 쓰지 않는다.
- 응답 연결이 끊겨도 실행은 멈추지 않는다. 클라이언트는 마지막으로 받은 이벤트의 `id` 다음부터 다시 읽고, 취소는 따로 요청한다.
