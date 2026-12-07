import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/runtime-macro";
import type { PermissionOption, SessionUpdate, ToolCallUpdate } from "@agentclientprotocol/sdk";
import {
  type Cause,
  Data,
  Effect,
  Function as EffectFunction,
  Match,
  Option,
  Schema,
} from "effect";
import { i18n } from "../i18n.ts";
import { optionalProperty } from "../optional-property.ts";
import type { CrossProviderMediaRunApproval } from "../providers/image-media-contracts.ts";
import type { AppApi, AppRequestFailed, GeneratedImageSummary } from "./app-api.ts";

/**
 * The `/image` composer command: a paid image made from the rest of the line, as the app's page
 * makes one. The editor is asked before the paid run and, for a conversation whose model is not
 * the image's provider, before the prompt goes there. The reply shows the image from the file
 * the app stored it in, so an editor on the app's machine shows it in the thread.
 */

/** What `/image` needs from the bridge: the app, and the editor's questions and updates. */
export interface ImageCommandContext {
  readonly api: Pick<AppApi, "generateImage" | "setClaudeImageConsent">;
  readonly sessionId: string;
  /** The id of the call that stands for the image in the editor. */
  readonly toolCallId: string;
  /** Asks the editor about the image call; the option it chose, none when it chose none. */
  readonly ask: (
    toolCall: ToolCallUpdate,
    options: ReadonlyArray<PermissionOption>,
  ) => Effect.Effect<Option.Option<string>, Cause.UnknownError>;
  readonly tell: (update: SessionUpdate) => Effect.Effect<void>;
  /** Ends when the editor stops the turn. */
  readonly stopped: Effect.Effect<void>;
}

/** How a request for an image ended. */
type ImageResult = Data.TaggedEnum<{
  Made: { readonly image: GeneratedImageSummary };
  Declined: {};
  Refused: { readonly failure: AppRequestFailed };
  Stopped: {};
}>;
const ImageResult = Data.taggedEnum<ImageResult>();

const title = () =>
  i18n._(
    msg({ message: "이미지 생성", comment: "Title of the image generation call in the editor" }),
  );

/** The paid run: the user makes the image or does not. */
const paidOptions = (): ReadonlyArray<PermissionOption> => [
  {
    optionId: "allow",
    name: i18n._(msg({ message: "만들기", comment: "Choice of the paid image question: make it" })),
    kind: "allow_once",
  },
  {
    optionId: "reject",
    name: i18n._(msg({ message: "취소", comment: "Choice of the paid image question: do not" })),
    kind: "reject_once",
  },
];

/** The prompt going to another provider: this once, from now on, or not. */
const crossProviderOptions = (): ReadonlyArray<PermissionOption> => [
  {
    optionId: "allow",
    name: i18n._(
      msg({ message: "이번만 허용", comment: "Choice: send this one image prompt to OpenAI" }),
    ),
    kind: "allow_once",
  },
  {
    optionId: "always",
    name: i18n._(
      msg({
        message: "항상 허용",
        comment: "Choice: always send image prompts of Claude conversations to OpenAI",
      }),
    ),
    kind: "allow_always",
  },
  {
    optionId: "reject",
    name: i18n._(msg({ message: "취소", comment: "Choice: do not send the prompt to OpenAI" })),
    kind: "reject_once",
  },
];

/** The reasons of an `image_route_unavailable` refusal the user can act on. */
const ShownRouteReason = Schema.Literals([
  "consent_disabled",
  "context_denied",
  "no_direct_route",
  "reroute_unavailable",
  "no chat model selected",
]);
const isShownRouteReason = Schema.is(ShownRouteReason);

/** What the user can do about each of them. */
const routeTexts = {
  consent_disabled: msg`Claude 대화에서는 이미지 생성이 꺼져 있습니다. 설정의 "Claude에서 이미지 생성"을 "매번 확인"이나 "항상 허용"으로 바꿔 주십시오.`,
  context_denied: msg`이미지 생성이 꺼져 있습니다. 설정에서 "이미지 생성 사용"을 켜 주십시오.`,
  no_direct_route: msg`이미지를 만들 OpenAI 경로가 없습니다. 앱에 OpenAI API 키(OPENAI_API_KEY)가 있어야 합니다.`,
  reroute_unavailable: msg`이미지를 만들 OpenAI 경로가 없습니다. 앱에 OpenAI API 키(OPENAI_API_KEY)가 있어야 합니다.`,
  "no chat model selected": msg`이 대화가 쓸 모델이 정해지지 않아 이미지를 만들 수 없습니다.`,
} satisfies Record<typeof ShownRouteReason.Type, MessageDescriptor>;

/** What the user reads when the app refused the image or failed to make it. */
const refusalText = ({ code, refusalReason }: AppRequestFailed) =>
  Match.value(code).pipe(
    Match.when("image_route_unavailable", () =>
      isShownRouteReason(refusalReason)
        ? i18n._(routeTexts[refusalReason])
        : i18n._(msg`이미지를 만들 수 없습니다: ${{ reason: refusalReason ?? code }}`),
    ),
    Match.when("image_execution_failed", () =>
      i18n._(
        msg`OpenAI가 이미지를 만들지 못했습니다. OpenAI 계정의 권한과 사용 한도를 확인해 주십시오.`,
      ),
    ),
    Match.when("image_record_failed", () =>
      i18n._(msg`이미지를 만들었지만 대화에 적지 못했습니다. 다시 시도해 주십시오.`),
    ),
    Match.when("run_in_progress", () =>
      i18n._(msg`이 대화가 아직 답하는 중입니다. 답변이 끝난 뒤 다시 보내 주십시오.`),
    ),
    Match.orElse(() => i18n._(msg`이미지를 만들지 못했습니다: ${{ code }}`)),
  );

/**
 * A Markdown image of a file on this machine, as T3 Code writes the images Codex makes: a
 * forward-slashed drive path, and the characters a destination would split or decode escaped.
 */
export const fileImageMarkdown = (file: string) => {
  const forward = /^[A-Za-z]:[\\/]/.test(file) ? file.replaceAll("\\", "/") : file;
  const escaped = forward
    .replace(/[%?#&\\\r\n]/g, encodeURIComponent)
    .replace(/[<>]/g, (bracket) => `\\${bracket}`);
  return `![](<${escaped}>)`;
};

/** The model that made an image and what it cost, in dollars. */
const madeWithCost = (model: string, cost: string) =>
  i18n._(msg`이미지를 만들었습니다. 모델: ${{ model }}, 예상 비용: 약 ${{ cost }}.`);

/** The reply to a made image: the model and its estimated cost, then the image. */
const madeText = ({ file, executorMediaModel, estimatedCostUsd }: GeneratedImageSummary) =>
  [
    estimatedCostUsd === undefined
      ? i18n._(msg`이미지를 만들었습니다. 모델: ${{ model: executorMediaModel }}.`)
      : madeWithCost(executorMediaModel, `$${estimatedCostUsd.toFixed(2)}`),
    fileImageMarkdown(file),
  ].join("\n\n");

/** Runs `/image prompt`: asks, makes the image, and answers with what came of it. */
export const runImageCommand: {
  (prompt: string): (context: ImageCommandContext) => Effect.Effect<string, Cause.UnknownError>;
  (context: ImageCommandContext, prompt: string): Effect.Effect<string, Cause.UnknownError>;
} = EffectFunction.dual(2, (context: ImageCommandContext, prompt: string) =>
  Effect.gen(function* () {
    if (prompt.length === 0)
      return i18n._(msg`그릴 것을 /image 뒤에 적어 주십시오. 예: /image 노을 지는 바닷가`);
    const { api, sessionId, toolCallId } = context;
    const rawInput = { prompt };
    const call = (question: string): ToolCallUpdate => ({
      toolCallId,
      title: question,
      kind: "other",
      status: "pending",
      rawInput,
    });
    const update = (fields: Omit<ToolCallUpdate, "toolCallId">) =>
      context.tell({ sessionUpdate: "tool_call_update", toolCallId, title: title(), ...fields });
    const generate = (approval?: CrossProviderMediaRunApproval) =>
      Effect.map(api.generateImage(sessionId, { prompt, approval }), (image) =>
        ImageResult.Made({ image }),
      );
    /** The app wants the user's yes to send the prompt to another provider. */
    const askCrossProvider = (approval: CrossProviderMediaRunApproval) =>
      Effect.gen(function* () {
        const chosen = yield* context.ask(
          call(
            i18n._(
              msg`이미지 프롬프트를 OpenAI로 보낼까요? Claude는 이미지를 직접 만들지 않으며 사용량은 OpenAI 계정에 귀속됩니다.`,
            ),
          ),
          crossProviderOptions(),
        );
        yield* update({ status: "in_progress" });
        return yield* Match.value(Option.getOrNull(chosen)).pipe(
          Match.when("allow", () => generate(approval)),
          Match.when("always", () =>
            Effect.andThen(api.setClaudeImageConsent("always"), generate()),
          ),
          Match.orElse(() => Effect.succeed(ImageResult.Declined())),
        );
      });

    yield* context.tell({
      sessionUpdate: "tool_call",
      toolCallId,
      title: title(),
      kind: "other",
      status: "pending",
      rawInput,
    });
    const paid = yield* context.ask(
      call(i18n._(msg`OpenAI로 이미지를 만들까요? 만들 때마다 비용이 듭니다.`)),
      paidOptions(),
    );
    const result: ImageResult = yield* Match.value(Option.getOrNull(paid)).pipe(
      Match.when("allow", () =>
        update({ status: "in_progress" }).pipe(
          Effect.andThen(generate()),
          Effect.catchTag("AppRequestFailed", (failure) =>
            failure.code === "image_approval_required" &&
            failure.refusalReason === "cross_provider" &&
            failure.approval !== undefined
              ? askCrossProvider(failure.approval)
              : Effect.fail(failure),
          ),
          Effect.catchTag("AppRequestFailed", (failure) =>
            Effect.succeed(ImageResult.Refused({ failure })),
          ),
          Effect.raceFirst(Effect.as(context.stopped, ImageResult.Stopped())),
        ),
      ),
      Match.orElse(() => Effect.succeed(ImageResult.Declined())),
    );

    return yield* ImageResult.$match(result, {
      Made: ({ image }) =>
        Effect.as(
          update({
            status: "completed",
            rawOutput: {
              savedPath: image.file,
              model: image.executorMediaModel,
              ...optionalProperty("estimatedCostUsd", image.estimatedCostUsd),
            },
          }),
          madeText(image),
        ),
      Declined: () =>
        Effect.as(
          update({ status: "failed", rawOutput: { declined: true } }),
          i18n._(msg`이미지를 만들지 않았습니다.`),
        ),
      Refused: ({ failure }) =>
        Effect.as(
          update({
            status: "failed",
            rawOutput: {
              error: failure.code,
              ...optionalProperty("reason", failure.refusalReason),
            },
          }),
          refusalText(failure),
        ),
      Stopped: () =>
        Effect.as(
          update({ status: "failed", rawOutput: { stopped: true } }),
          i18n._(msg`이미지 생성을 멈췄습니다.`),
        ),
    });
  }),
);
