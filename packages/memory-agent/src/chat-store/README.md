# chat-store

SQLite에 저장하는 채팅 행의 모양(`schema.ts`)과, 예전 라이브러리(TanStack)가 쓴 행을 지금의 모양으로 옮기는 마이그레이션을 둔다.

- `StoredUsage`에서 `inputTokens`는 캐시 읽기와 쓰기를 포함하고, `cachedInputTokens`와 `cacheWriteInputTokens`와 `reasoningTokens`는 전체의 일부다. 더하면 두 번 세게 된다.
- `StoredRunStatus`의 `interrupted`는 끝난 상태가 아니라 사용자를 기다리는 상태다.
- `stopReason`이 `error`나 `aborted`인 assistant 메시지는 다음 요청에서 그 도구 결과와 함께 뺀다.
- 마이그레이션은 여러 번 돌려도 같은 결과여야 하고, 뜻이 같은 행의 글자는 바꾸지 않는다.
