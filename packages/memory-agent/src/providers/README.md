# providers

## Overview

`packages/memory-agent/src/providers`는 모델 공급자 계층이다. 저장된 공급자 ID(`openai`, `anthropic`, `openai-compatible`)를 연결 방식(구독 OAuth 또는 호환 엔드포인트)으로 해석하고, 인증·모델 카탈로그·런 단위 Effect AI `LanguageModel` 런타임 계약을 정의한다. `ProviderRegistry`와 `ActiveProvider`로 저장된 공급자/모델 선택을 해석한다. 이미지 생성(route catalog → image router 점수화 → 교차 공급자 동의 → OpenAI Images API 직접 실행 → 첨부 저장), 공급자 네이티브 도구 정책·기능 레지스트리, 모델별 기능 플래그도 이 디렉터리에 Effect `Context.Service`로 있다.

## Interface

- `ProviderId` / `ProviderVendor` / `SubscriptionAccountProvider` — 저장되는 공급자 ID 리터럴 스키마(`openai`, `anthropic`, `openai-compatible`)와 벤더·구독 계정 공급자 스키마
- `providerConnection` / `ProviderConnection` / `NativeToolSupport` — 공급자 ID를 `subscription` 또는 `compatible-endpoint` 연결과 네이티브 도구 지원 여부로 한 번에 해석하는 TaggedUnion
- `ModelSelection` / `SubscriptionModelSelection` / `CompatibleModelSelection` / `CatalogTarget` / `ProviderModel` / `ModelCapabilities` / `CacheRetention` — 공급자+모델+reasoningEffort 선택(호환 선택은 엔드포인트 계정 `account`도 담는 유니언), 카탈로그를 읽을 대상(공급자, 호환이면 계정), 카탈로그 모델, 입력 모달리티·도구 호출·추론 능력 스키마
- `ProviderUnavailable` / `ModelUnavailable` / `ProviderOperationFailed` — 공급자 계층 TaggedError(operation: auth|catalog|model)
- `AuthConnectionState` / `AuthStatus` / `AuthProvider` — signed-out|pending|signed-in|error 로그인 상태 TaggedEnum과 status/connect/cancel/disconnect 인증 수명주기 인터페이스. 타입은 비공개 TaggedUnion Schema에서 꺼낸다
- `ProviderAuthState` — 브라우저가 받는 `AuthConnectionState` Schema. pending의 `authorizationUrl`이 `authUrl`이다
- `ModelCatalog` / `AgentModelRuntime` / `RunModel` / `ModelRun` / `ShownFailure` / `ProviderConfiguration` / `ProviderServices` — 모델 목록·선택, 런 단위 Effect AI 모델 생성(Scope 필요), 컨텍스트 창, 사용자 표시용 실패 계약
- `ActiveProvider` — GlobalConfig와 ProviderRegistry로 저장된 공급자/모델을 resolve하고 models/runtime/auth/authFor를 제공하는 Context.Service(`ActiveProvider.layer`). 역할·대화 모델: `forConversation(conversationModel)`(대화의 자기 모델, 없으면 `selected`), `chosenFor(role)`(그 역할에 고른 모델, 없으면 null), `selectedFor(role, conversationModel?)`(Goal 역할과 개선 해석: 고른 모델, 없으면 `conversationModel`, 그것도 없으면 `selected`), `chooseFor(role, selection | null)`(공급자 목록에 그 모델·추론 단계가 있을 때만 저장, null이면 지움). `role`은 `ModelRole`이다
- `clearRoleAccountPins` / `roleModelSlots` / `roleSlotAccountMode` / `RoleAccountMode` / `ClearedRolePins` — 순수 함수(role-account-pins.ts): Settings의 역할 슬롯(plannerModel·executorModel·verifierModel·skillRouterModel·improvementModel) 중 제거된 구독 계정(`accountId`)을 아직 가리키는 슬롯에서만 `account` 고정을 지운 settings·GlobalConfig patch·바뀐 슬롯을 돌려주고(호환·타 계정·타 공급자는 유지), `roleSlotAccountMode`는 역할 슬롯의 계정 해석 모드(`off`, `follows_selected_model`, `follows_provider_account`, `pinned_account`, `compatible_endpoint`)를 분류한다
- `AgentRole` — Goal 역할 `planner`·`executor`·`verifier` 리터럴 Schema(`contracts.ts`)
- `ModelRole` — 사용자가 모델을 따로 고를 수 있는 역할: `AgentRole`과 `find_skill`의 `skillRouter` 리터럴 Schema(`contracts.ts`)
- `ProviderRegistry` / `ProviderRegistryApi` / `providerRegistryFrom` — 공급자 configuration 조회(`get(provider)`), 선택이 보는 configuration(`configurationOf(target)`)과 runtime(`runtime(selection)`) 조회 레지스트리 서비스(registry.ts). 호환 선택은 그 선택이 적은 계정의 모델 목록과 runtime을 받는다
- `SubscriptionProviderRegistry` / `AccountSubscriptionProviderRegistry` — 구독 공급자 레지스트리 구성(subscriptions.ts; 이름만 확인)
- `createSubscriptionProvider` / `parseSubscriptionCatalog` / `ProductOAuthClient` — 구독 OAuth 공급자 configuration 생성과 구독 카탈로그 페이지 파싱(subscription-provider.ts; 시그니처만 확인)
- `createSubscriptionRuntime` / `createSubscriptionRuntimeImplementation` — 구독 계정 공급자용 `AgentModelRuntime` 생성(subscription-runtime.ts; 시그니처만 확인)
- `OpenAICompatibleSettings` / `makeOpenAICompatibleSettings` / `OpenAICompatibleFailed` — OpenAI 호환 엔드포인트 계정·키·모델 설정 서비스(openai-compatible.ts; 시그니처만 확인)
- `CompatibleAccount` / `CompatibleAccounts` / `OpenAICompatibleConfiguration` / `CompatibleReasoning` / `compatibleAccountsOf` / `compatibleEndpointModel` / `compatibleToolCalling`(선택이 적은 계정·모델 기준) / `OPENAI_COMPATIBLE_DEFAULT_CONTEXT_WINDOW` — 호환 엔드포인트 설정 스키마와 헬퍼(openai-compatible-config.ts; 이름·시그니처만 확인)
- `readCompatibleReasoning` / `CompatibleModelPage` — 호환 서버 `/models` 페이지에서 모델의 reasoning 레벨을 읽는 dual 함수
- `CrossProviderMediaConsent` / `makeCrossProviderMediaConsent` / `decideCrossProviderMediaConsent` / `crossProviderMediaConsentKey` / `CrossProviderMediaConsentStoreFailed` — 교차 공급자 미디어 실행 동의(always|ask|disabled) 판정·저장 서비스
- `ImageFeature` / `makeImageFeature` / `decideImageContext` / `imageProviderWorkflowPrompt` — 이미지 생성 사용자 설정과 run 단위 이미지 컨텍스트 게이트. 설정 값 `ImageFeatureStatus`는 `contracts.ts`의 Schema다
- `openAIImageRouteContracts` / `ImageRouteContract` / `ImageExecutorModel` — 이미지 라우트 계약 정의. `ImageExecutorModel`의 타입은 `ImageExecutorModelSchema`에서 꺼내고 `Data.taggedEnum` 생성자를 붙인다
- `ImageRouter` / `makeImageRouter` / `rankImageRoutes` / `ImageRouteDecision` / `ImageRerouteConfirmation` / `ImageRouteScore` — 미디어 라우트 점수화·선택 서비스와 결정/재라우팅 확인 TaggedEnum
- `ImageRouteFacts` — 라우트별 계정 사실 서비스(`layerFrom`, `unavailableLayer`, `authenticatedRoutesLayer`)
- `DirectImageExecutor` — OpenAI Images API 직접 실행 서비스(`openAIEnvironmentLayer`, `unavailableLayer`, `layerFrom`)와 `DirectImageExecutionFailed`
- `ImageMediaWorkflow` / `makeImageMediaWorkflow` / `ImageMediaApprovalRequired` / `ImageMediaUnavailable` / `ImageMediaExecutionFailed` / `CrossProviderMediaRunApproval` — 승인→라우팅→실행→첨부 저장 이미지 워크플로. 승인·자산 Schema(`CrossProviderMediaRunApproval`, `ImageApprovalReason`, `ImageMediaAsset`)는 브라우저도 쓰는 `image-media-contracts.ts`에 있다
- `RouteCatalog` / `makeRouteCatalog` / `ChatRoute` / `MediaRoute` / `RouteCatalogRefreshFailed` / `UnknownCatalogRoute` — 채팅·미디어 실행 라우트 카탈로그 서비스(route-catalog.ts; 시그니처만 확인)
- `ProviderToolPolicy` / `ProviderToolRuntime` / `makeProviderToolPolicy` / `decideProviderToolExposure` / `classifyProviderToolRisk` / `hasRequiredProviderToolAuthority` 및 `ProviderTool*` TaggedError — 공급자 네이티브 도구를 모델에 노출할지 정하는 정책(앱·사용자 설정, 위험도, 신뢰 권한, 기능 플래그)과, 노출된 도구를 모델 도구로 만드는 `compose`(tool-policy.ts). 실행은 provider가 하고 이 모듈은 실행하지 않는다
- `ProviderToolCapabilityRegistry` / `makeProviderToolCapabilityRegistry` / `providerToolDescriptors` / `filterProviderTools` / `ProviderToolId` / `providerTools` — 도구 기술자·모델 메타데이터 레지스트리와 도구 ID 스키마(tool-capabilities.ts, provider-tool-id.ts, provider-tools.ts; 이름만 확인)
- `ModelFeatureFlags` / `decideModelFeatureFlag` / `OPENAI_CHAT_MODELS` / `ANTHROPIC_MODELS` / `OPENAI_IMAGE_MODELS` / `openAIModelToolCapabilities` / `anthropicModelToolCapabilities` / `failedReasons` — 모델별 기능 플래그 서비스, 정적 모델 카탈로그·도구 능력 표, 실패 이유 수집 헬퍼
- 하위 디렉터리 없음

- 계정 전환과 역할 슬롯: `POST /api/accounts` 구독 `select`는 그 공급자의 활성 계정만 바꾸고 역할 슬롯을 건드리지 않는다(역할마다 공급자·엔진/호환 모델·계정 고정이 다를 수 있다). `remove`만 제거된 계정 id를 가리키던 죽은 핀을 지운다. 엔진 MCP의 `list_provider_accounts`(계정·호환 엔드포인트·quota·선택적 모델 목록·`roleSlots.accountMode`), `select_provider_account`(구독/호환 계정 전환), `set_model_selection`(전역 기본/역할별/대화별 모델·계정 설정)이 이것을 쓰며 토큰·apiKey·keychain·자격 증명은 읽지 않는다.

## Invariants

- `ProviderId`는 저장되는 연결 ID다. `openai-compatible`은 OpenAI 벤더 ID가 아니다. 소비자는 `providerConnection`으로 한 번 해석한 뒤 연결 종류와 `nativeTools`로 분기해야 한다(contracts.ts 주석).
- 모델은 언제나 공급자와 함께 식별한다(`ModelSelection`에 provider 필수). 호환 모델은 엔드포인트 계정까지 함께 식별한다(`account` 필수). 역할 모델은 하단 전환기에서 고른 호환 계정이 바뀌어도 자기 계정에서 돈다. 전역 선택(`models.selected`)은 그 시점에 선택된 호환 계정을 `account`로 채운다.
- `AuthProvider`에는 의도적으로 토큰·자격증명 getter가 없다. 추가하지 말 것.
- `ShownFailure`는 앱의 문구만 담고 공급자 원문 텍스트를 절대 담지 않는다.
- `RunModel.historyKey`는 자격증명을 보관하지 않고 연결 ID만 고정한다. `RunModel.source`는 모델이 쓰는 모든 메시지에 기록되고 replay가 비교한다.
- `RunModel.promptCacheFor`는 provider가 요청 앞부분을 캐시하는 시간이다. compaction은 이 시간이 지난 앞 요청에 이어 붙이지 않는다. Anthropic 구독은 요청한 보존(`long` 1시간, `short` 5분), OpenAI 구독은 자동 캐시의 문서 최소치인 5분, compatible은 서버가 밝히지 않으므로 1시간이다. 로컬 서버(vLLM, llama.cpp)는 시간이 아니라 메모리가 찰 때 앞부분을 내보내고, 5분일 때는 같은 대화의 다음 요청이 9~13분 뒤에 와서 수백 메시지 요청을 다시 계산한 경우가 하루 로그에 60번 있었다(2026-11-18). 이미 내보낸 앞부분에 이어 붙여도 다시 계산하는 것보다 더 들지 않는다.
- `RunModel.defersTools`는 provider가 도구를 discovery의 답이 가리킬 때까지 미뤄 둘 수 있는지다. Anthropic 구독만 참이다. 이때 루프는 lazy 도구를 모두 처음부터 싣고, Anthropic 요청은 그 도구를 `defer_loading`으로, discovery의 답을 `tool_reference`로 보낸다(`model/subscription.ts`).
- `AgentModelRuntime.model`은 `Scope.Scope`를 요구한다. 런에 고정된 계정 등은 scope가 닫힐 때 해제된다. 루프는 런마다 모델 하나를 만들고 프롬프트 캐시는 thread로 키잉한다.
- 역할의 모델은 `plannerModel`·`executorModel`·`verifierModel`에 따로 저장하고, 전역 선택(`provider`·`model`·`reasoningEffort`)을 바꾸지 않는다. 고른 모델이 없는 역할만 전역 선택을 따른다(decisions.md 2026-11-09). skill router 모델은 `skillRouterModel`에 저장하고, 없으면 전역 선택을 따르지 않고 꺼진다.
- 대화의 자기 모델은 `sessions.model_selection`에 있고 전역 선택을 바꾸지 않는다. 대화를 바꾸는 쪽은 `ActiveProvider.checked(selection)`으로 그 공급자(호환이면 그 엔드포인트 계정)의 목록에 모델과 추론 단계가 있는지 먼저 확인한다. `chooseFor`가 역할 모델을 저장하기 전에 하는 확인과 같은 함수다.
- `ActiveProvider`는 다른 공급자로 조용히 대체하지 않는다. 설정에 provider가 없으면 `provider`는 `openai`, `selected`는 null이다. `authFor`는 `ProviderUnavailable`/`ProviderOperationFailed`를 `AuthConnectionState.error`로 바꿔 보고한다.
- 운영 이미지 라우트는 `productionEnabled && verification === "verified"`인 계약만이다. `openai:provider_tool:image_generation`은 unverified·비활성이고, Anthropic 이미지 생성은 unsupported다.
- `decideImageContext`: 사용자 설정 활성, 명시적 `generate_image` 의도, 선택된 라우트가 모두 있어야 허용한다. Provider Tool 주입과 워크플로 프롬프트 주입은 `provider_tool` 모드에서만, 직접 워크플로는 `direct_adapter`에서만 허용한다.
- `imageProviderWorkflowPrompt`는 실패 뒤 사용자 확인 없이 다른 유료 라우트로 재시도·전환하지 말라고 지시한다. 실행 실패는 `ImageMediaExecutionFailed.reroute`에 `confirmation_required` 재라우팅 확인을 싣는다.
- 교차 공급자 동의 키 형식은 `${initiatorProvider}->${executorProvider}:${capability}`이다. 같은 공급자면 항상 허용한다. 저장된 쌍이 없으면 기본값은 `disabled`이다. 설정 version은 1이다.
- `ImageMediaWorkflow.generate`는 `approved`가 false면 먼저 `ImageMediaApprovalRequired(paid_execution)`로 실패한다. 그 다음 trim한 prompt가 비면 `prompt_empty`로 실패하고, catalog가 있으면 refresh를 먼저 한다.
- `DirectImageExecutor.openAIEnvironmentLayer`는 환경의 `OPENAI_API_KEY`가 필요하다(없으면 `not_configured`). executorMediaModel이 `explicit`이어야 하고, 2xx가 아니면 `provider_rejected`(status 포함)다. 호출자 AbortSignal은 fetch init signal과 `AbortSignal.any`로 합친다.
- 이미지 라우팅 입력 검증: `sourceImageCount`는 0 이상 정수, 비용 상한은 유한한 0 이상이다. 라우트 fact의 quality·speed는 0..1 유한값이어야 한다. 잘못된 비용은 보고된 그대로 두어 라우트를 부적격으로 만들고 점수가 NaN일 수 있다. 엄격한 비용 상한에서 비용을 모르면 부적격이다.
- `ImageRouteFacts.authenticatedRoutesLayer`는 `direct_adapter`이면서 `authentication.verified`인 라우트만 available로 본다. 실제 계정 이미지 접근은 실행 시점에 검증한다.
- 호환 엔드포인트 reasoning 레벨은 모델 목록의 명시 확장(`capabilities.reasoning`), 알려진 서버(`owned_by` = `strata`)의 고정 레벨, `supported_parameters`(빈 options) 순서로만 정한다. 파라미터 지원만으로 유효 레벨이나 wire 매핑을 정하지 않는다(`docs/decisions.md` 2026-10-25).
- 호환 모델이 내놓는 레벨(`offeredReasoning`)은 사용자가 모델에 적은 목록(`userReasoning`), 위 규칙으로 서버가 공개한 비지 않은 목록, 표준 레벨(`none`·`low`·`medium`·`high`, `reasoningEffortsSource: "standard"`) 순서다. 시작 레벨은 사용자 목록의 `default`만 정하고, 나머지는 `default`(전송 안 함)다. 모델 목록을 다시 읽어도 사용자 목록은 그대로 둔다(`docs/decisions.md` 2026-11-18).
- 호환 `cheapestEffort`(요약·해석·권한 분류 같은 단일 호출)는 사용자가 적었거나 서버가 공개한 레벨에서 고른다. 표준 레벨은 서버가 받는지 모르므로 쓰지 않는다. 대화가 `none`이고 `none`이 공개됐으면 `none`, 그 외에는 `low`가 공개됐을 때 `low`다. 공개된 레벨이 없거나 해당 레벨이 없으면 `default`(전송 안 함)다. 구독 모델의 `low`/`none`과 같은 규칙이다.
- `failedReasons`는 체크 목록 순서를 유지한다.
- Context.Service 키는 `memory-agent/providers/<file>/<Service>` 형식 문자열이다.

## Side Effects

- GlobalConfig 읽기/쓰기: `ActiveProvider`(provider 설정 읽기), `ImageFeature`(`imageGenerationEnabled` update), `CrossProviderMediaConsent`(`crossProviderMediaConsent` update), `ModelFeatureFlags`·`OpenAICompatibleSettings`(시그니처상 GlobalConfigApi 사용)
- 네트워크: `DirectImageExecutor.openAIEnvironmentLayer`가 `https://api.openai.com/v1/images/generations`로 POST(FetchHttpClient). 구독 OAuth·호환 엔드포인트 모델 조회도 네트워크를 쓴다(subscription-provider.ts, openai-compatible.ts; 본문 미확인)
- 환경 변수: `OPENAI_API_KEY`를 `ConfigProvider.fromEnv()`로 읽는다
- 첨부 저장: `ImageMediaWorkflow`가 생성 이미지를 `Attachments.save`로 영속화한다
- 난수·해시: `ImageMediaWorkflow`는 `SecureRandom` 서비스를 받는다(run id). `makeOpenAICompatibleSettings`는 `random`(`SecureRandom`, 계정 id)과 `digest`(`Digest`, endpoint별 기록 키)를 받는다
- 파일시스템/키체인: openai-compatible.ts의 `keychain`/`CompatibleKeyring`이 `FileSystem`·`Path` 컨텍스트로 자격증명을 저장한다(시그니처만 확인).

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
