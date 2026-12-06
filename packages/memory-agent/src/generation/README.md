# generation

## Overview

`packages/memory-agent/src/generation`은 에디터가 글 생성(t3code의 커밋 글, PR 제목과 본문, 브랜치 이름, thread 제목)에 쓰는 단발 모델 호출이다. 요청이 준 JSON Schema의 모양으로 모델 하나에게 한 번 묻고, 답을 JSON으로 읽어 그 schema에 맞는지 확인한 뒤 돌려준다. 도구, 기억 recall, 대화 저장은 없다. 앱 API의 `POST /api/generation`(`api/app-api/generation.ts`)이 이 서비스를 부른다.

## Interface

- `GenerationRequest` — 요청 Schema(`contracts.ts`, 서버 코드를 import하지 않는다). `prompt`(비어 있지 않은 글), `schema`(답이 맞아야 하는 JSON Schema 객체), `model?`(`ModelSelection`, 없으면 앱이 고른 모델), `images?`(`GenerationImage` 최대 `maxGenerationImages`개)
- `GenerationImage` — `{ mimeType: AttachmentMimeType, data }`. `data`는 base64이고 바이트로 `maxGenerationImageBytes`(5MiB)까지다
- `StructuredGeneration` — `Context.Service`, `StructuredGeneration.layer`로 제공한다. API는 `generate(request)`이고 성공하면 schema에 맞는 `JsonValue`를 준다
- `generationInstructions(schema)` — 모델이 받는 system 프롬프트. 요청이 user 메시지라는 것, 도구와 질문과 설명을 쓰지 말 것, 그 schema에 맞는 JSON 하나만 답할 것을 말하고 schema를 그대로 붙인다
- 하위 디렉터리 없음

## Invariants

- `generate`의 실패는 앱 API 거부 값(`{ error, ... }`)이다. 앱 설정을 읽지 못한 `GlobalConfigFailed`만 `Error`로 남고, handler가 500으로 바꾼다.
  - 모델을 주지 않았고 앱에도 고른 모델이 없으면 `model_selection_required`.
  - 모델의 provider를 쓸 수 없으면 `provider_unavailable`과 `provider`.
  - provider가 로그인되어 있지 않으면 `login_required`와 그 `auth`(`AuthConnectionState`; handler가 페이지 모양으로 바꾼다).
  - 로그인 상태나 모델 목록을 읽지 못하면 `model_list_failed`.
  - 요청이 준 모델을 provider가 그 effort와 함께 나열하지 않으면 `model_unavailable`과 provider·model·reasoningEffort. 앱이 고른 모델은 다시 확인하지 않는다.
  - 모델 호출이 실패하면 `generation_failed`. provider의 글은 넘기지 않고 태그만 로그에 남긴다.
  - 모델을 고르는 데서 답이 끝나기까지 2분이 넘으면 `generation_timeout`.
  - 답이 JSON이 아니거나 schema에 맞지 않으면 `output_schema_mismatch`와 `issues`(검증기가 말하는 `위치: 까닭`, 최대 20개). JSON이 아닌 답은 `#: The answer is not JSON.` 하나다.
- 로그인과 모델 확인은 모델을 부르기 전에 한다. 거부된 요청은 모델을 부르지 않는다.
- 답의 JSON은 답 전체, 답을 감싼 code fence의 안, 처음 `{`부터 마지막 `}`까지 순서로 찾는다. schema 확인은 tool 입력 확인과 같은 검증기(`jsonSchemaIssues`)를 쓴다.
- 이미지는 provider가 그 모델이 이미지를 읽는다고 할 때만 보낸다. 읽지 못하는 모델에는 이미지 없이 prompt만 보낸다.
- 모델 호출은 호출마다 새 thread id로 하고 prompt cache를 남기지 않는다(`singleAnswer`). effort는 선택에 적힌 그대로 쓴다.
- API 사용량은 기록하지 않는다. 사용량 장부는 대화(`rootSessionId`)에 묶이는데 이 호출에는 대화가 없다.
- `StructuredGeneration.layer`는 `ActiveProvider`와 `SecureRandom`을 요구한다.

## Side Effects

- LLM 호출: `singleAnswer`로 고른 provider의 모델을 한 번 부른다. 요청이 끊기면 호출도 멈춘다.
- 네트워크: 로그인 상태와 모델 목록을 provider에서 읽는다(`auth.status`, `ActiveProvider.checked`, `models.acceptsImages`).
- 설정 읽기: 모델을 주지 않은 요청은 `GlobalConfig`의 provider와 그 provider가 고른 모델을 읽는다.
- 로깅: 모델 호출 실패를 `logFailure("Structured generation failed")`로 태그만 남긴다.

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp test run tests/structured-generation.test.ts` (`packages/memory-agent`에서)
