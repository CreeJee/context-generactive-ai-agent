import { nativePromise, runNativeEffect } from "../runtime/native-effect.ts";
import {
  Array as Arr,
  Cause,
  Function,
  Result,
  HashMap,
  HashSet,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Match,
  Predicate,
  Ref,
  Semaphore,
  Stream,
  Struct,
  Deferred,
  Data,
} from "effect";
import { SessionChange } from "../api/engine-api/sessions.ts";
import { Base64, Hex } from "effect/encoding";
import { Digest, SecureRandom } from "effect/crypto";
import { FetchHttpClient, HttpClientError } from "effect/http";
import { HttpApi, HttpApiClient } from "effect/http-api";
import type { JsonValue } from "../json.ts";
import { optionalProperty } from "../optional-property.ts";
import { isTruthy } from "../truthy.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as acp from "@agentclientprotocol/sdk";
import type {
  AgentContext,
  ContentBlock,
  McpServer,
  NewSessionRequest,
  PermissionOption,
  RequestPermissionResponse,
  SessionUpdate,
  StopReason,
  Stream as AcpStream,
  ToolCallContent,
  ToolCallUpdate,
  ToolKind,
} from "@agentclientprotocol/sdk";
import type { BoardAgentRole, SubagentStatusView } from "../subagents/subagent-state.ts";
import type { subagentToolNames } from "../subagents/subagents.ts";
import { Option, Schema } from "effect";
import {
  ChatApi,
  type ChatMessage,
  maxPageSize,
  MessagePart,
  type PendingInterrupts,
  Refusal,
  refusalStatus,
  type ResumeEntry,
  type RunEvent,
  type RunInput,
} from "../api/chat-api.ts";
import {
  compactionEvent,
  CompactionReport,
  ContextView,
  contextUsageEvent,
} from "../agent/run-state.ts";
import { CallOutput, callOutputEvent } from "../runs/call-output.ts";
import { EventsGroup } from "../api/engine-api/events.ts";
import type { ChangeStreamFrame } from "../events/contracts.ts";
import { attachmentUrl } from "../attachments/urls.ts";
import { AgUiEvent, RunResult } from "../runs/chunks.ts";
import {
  EngineRequestFailed,
  EngineRequestReason,
  AuthSummary,
  ModelSelectionInput,
  requestFailure,
  type EngineApi,
  type RunSummary,
  type SessionModel,
  type SessionSummary,
  type GoalStateChange,
  type ProjectSummary,
} from "./engine-api.ts";
import * as launch from "./engine-launch.ts";
import { answerBoardCommand } from "./board-command.ts";
import { runImageCommand } from "./image-command.ts";
import { changedPath, fileChangeOf, type FileText, proposedDiff, provenDiff } from "./file-diff.ts";
import { modelOptions, offeredModels, pickedModel } from "./model-options.ts";
import { withNamedSkillsRead } from "./skill-mentions.ts";
import { toolResultView } from "./tool-result.ts";
import { toolLocations, toolRawInput, toolTitle, toolView, type ToolView } from "./tool-view.ts";
import {
  type AskedCall,
  type ConversationToolApprovals,
  createConversationToolApprovals,
} from "./tool-approvals.ts";
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/runtime-macro";
import { i18n } from "../i18n.ts";
import { EditorMcpServer } from "../mcp/contracts.ts";
import { PermissionMode } from "../projects/contracts.ts";
import { projectAtFolder } from "../projects/folder-project.ts";
import { type ProviderId, SubscriptionAccountProvider } from "../providers/contracts.ts";
import type { AccountLoginState } from "../oauth/contracts.ts";
import { openInBrowser } from "../runtime/open-in-browser.ts";
import { SecretRedactor } from "../secrets/redactor.ts";
import { runCommandSpec } from "../tools/definitions.ts";
import {
  RunFailureCode,
  runFailureCodeOf,
  runFailureText,
  type ShownFailure,
} from "../runtime/shown-failure.ts";
import { Schedule } from "effect";
import { SupervisedStep, superviseRetry } from "../runtime/supervised-retry.ts";
import { logFailure } from "../runtime/logged-failures.ts";

/** How often a prompt checks for subagent calls waiting for approval. */
const bridgePollMs = 1_500;
/** How often a prompt looks again for the turn the engine starts from a left message. */
const idleRecheckMs = 300;
/** Largest file whose change the editor is shown as a diff of the whole file. */
const maxDiffFileBytes = 1024 * 1024;
/**
 * How long each model listing is waited for: an endpoint that does not answer by then (the engine
 * waits on it) is left out of the editor's model picker.
 */
const modelListWaitMs = 5_000;
/**
 * How long opening a session waits for the model listing once the rest is done. A later listing
 * reaches the editor as a `config_option_update`, so a slow endpoint never holds up the session.
 */
const modelListGraceMs = 300;
/**
 * How long the bridge gathers the engine's change events before it reads what they name, so a burst
 * of them costs one request for each thing that may have changed.
 */
const changeWindowMs = 300;
/** At most this many change events are gathered for one read. */
const changeBatch = 64;
/** The engine sends a heartbeat every 15 seconds on its change streams; one silent this long is gone. */
const changeSilenceMs = 45_000;
/** How long the bridge waits before it follows the engine's changes again after a stream ended. */
const changeReconnectMs = 5_000;
/** How long the bridge waits before it joins a run again whose stream was cut off. */
const rejoinDelayMs = 1_000;

/**
 * The ACP extension notification that tells the client when a run the bridge forwards outside a
 * prompt begins (`running`) and ends (`idle`). A client shows such a run as a turn of its own,
 * which no `session/prompt` answer ends. Runs of a prompt are not reported: the prompt's answer
 * ends them, and an `idle` would end the client's turn before an approval or a failure.
 */
const workNotification = "_context-agent/work";

/**
 * The ACP extension notification that tells the client which of the conversation's agents are at
 * work: its Goal's Goal tasks, checks and merges, and the subagents its runs started. Each tells the
 * whole list, `{ sessionId, agents: [{ id, title }] }`, and only when it changed; an empty list
 * says that none is. A client such as t3code shows them as the conversation's background agents,
 * and its stop of them reaches the bridge as a `session/cancel` with no prompt open.
 */
const agentsNotification = "_context-agent/agents";

/**
 * What a client says at initialize when it answers `session/request_permission` while none of its
 * prompts is open: `clientCapabilities._meta["context-agent"].answersApprovalOutsidePrompt`.
 * Only then does the bridge ask about the approvals a run it forwards outside a prompt stops for.
 * Zed, for one, takes an approval request only inside a prompt.
 */
const ApprovalOutsidePrompt = Schema.Struct({
  "context-agent": Schema.Struct({ answersApprovalOutsidePrompt: Schema.Literal(true) }),
});
const decodeApprovalOutsidePrompt = Schema.decodeUnknownOption(ApprovalOutsidePrompt);

/**
 * The names of the editor's own MCP servers among those it passes, which a client such as t3code
 * gives at initialize: `clientCapabilities._meta["context-agent"].ownMcpServers`. The editor
 * authorizes their tools, so the engine asks about them only in `supervised` mode.
 */
const OwnMcpServers = Schema.Struct({
  "context-agent": Schema.Struct({ ownMcpServers: Schema.Array(Schema.String) }),
});
const decodeOwnMcpServers = Schema.decodeUnknownOption(OwnMcpServers);

/**
 * A tool call the model is still writing: its tool, and the arguments streamed so far. A call that
 * changes a file also keeps the file as read once its arguments were complete.
 */
interface StreamedCall {
  readonly name: string;
  readonly args: string;
  readonly before: Option.Option<FileText>;
}

interface PromptTurn {
  readonly client: AgentContext;
  readonly calls: Ref.Ref<HashMap.HashMap<string, StreamedCall>>;
  readonly cancelled: Ref.Ref<boolean>;
  readonly failure: Ref.Ref<Option.Option<ShownFailure<RunFailureCode>>>;
  /**
   * Set on the turn that forwards a run the engine started by itself: a prompt completes it to take
   * the session over. A prompt's own turn has none.
   */
  readonly handover: Option.Option<Deferred.Deferred<void>>;
  /** Completed once the turn has let the session go, for a prompt that waits to carry it on. */
  readonly ended: Deferred.Deferred<void>;
}

/**
 * How far a run's events have reached the editor, so a later reader continues after them. A run
 * whose events stopped short of its end (a forwarding handed over to a prompt, a stream cut off) is
 * read on from `after` by whoever reads the conversation's runs next, before anything else.
 */
interface ForwardedRun {
  readonly runId: string;
  /** The last event the editor got; none before the first. */
  readonly after: Option.Option<string>;
  /** Whether its events reached the editor to the end of the run's stream. */
  readonly readToEnd: boolean;
}

/** Where the editor's reading of `runId` stands in `last`: after its last event, or at the start. */
const afterIn = (last: Option.Option<ForwardedRun>, runId: string) =>
  Option.flatMap(
    Option.filter(last, (run) => run.runId === runId),
    (run) => run.after,
  );

interface BridgeSession {
  readonly id: string;
  readonly project: ProjectSummary;
  /** The folder the editor opened: the project's own, or another worktree of its repository. */
  readonly root: string;
  readonly turn: Ref.Ref<Option.Option<PromptTurn>>;
  /** The connection's editor, for updates no prompt asked for. */
  readonly client: AgentContext;
  readonly forwarded: Ref.Ref<Option.Option<ForwardedRun>>;
  /** The instructions the editor last wrapped around a prompt of this conversation. */
  readonly editorInstructions: Ref.Ref<Option.Option<string>>;
  /** The Goal as the editor was last told, so it hears only of a change. */
  readonly goalTold: Ref.Ref<Option.Option<string>>;
  readonly planTold: Ref.Ref<Option.Option<string>>;
  readonly planGoalTaskTold: Ref.Ref<Option.Option<string>>;
  readonly titleTold: Ref.Ref<Option.Option<string>>;
  /** Conversation-scoped permission grants (`allow_always`), serialized and reset on mode change. */
  readonly toolApprovals: ConversationToolApprovals;
  /** The agents at work as the editor was last told (`agentsNotification`); none at first. */
  readonly agentsTold: Ref.Ref<string>;
  /**
   * Held while the conversation's state or name is read from the engine and told to the editor, so an
   * older read is never told after a newer one.
   */
  readonly telling: Semaphore.Semaphore;
}

/**
 * What the engine's change events may say changed of a conversation: its Goal and Plan, its name, or
 * which of its agents are at work.
 */
type Change = "goal" | "title" | "agents";

/** The part of the engine's API the bridge follows for changes: its invalidation streams. */
class ChangeEventsApi extends HttpApi.make("change-events").add(EventsGroup) {}

/**
 * Whether a frame of one of the engine's change streams says that something of `topics` may have
 * changed. A stream's `ready` does too: the engine may have changed while no stream was open.
 */
const namesChange = (topics: ReadonlyArray<string>) =>
  Match.type<ChangeStreamFrame>().pipe(
    Match.discriminatorsExhaustive("event")({
      ready: () => true,
      changed: ({ data }) => Arr.contains(topics, data.topic),
      heartbeat: () => false,
    }),
  );

/** The topics of a conversation's own stream that name each thing that may have changed of it. */
const ownTopics = {
  goal: ["run-state", "all"],
  agents: ["subagents", "all"],
} as const satisfies Partial<Record<Change, ReadonlyArray<string>>>;

/** What a frame of the conversation's own stream says may have changed of it. */
const ownChanges = (frame: ChangeStreamFrame): ReadonlyArray<Change> =>
  Arr.filter(["goal", "agents"] as const, (change) => namesChange(ownTopics[change])(frame));

/** Tells the editor that a run forwarded outside a prompt began (`workNotification`). */
const reportWorkBegan = (session: BridgeSession) =>
  Effect.sync(
    () => void session.client.notify(workNotification, { sessionId: session.id, state: "running" }),
  );

/**
 * Tells the editor that the run ended. No prompt answers it, so a failed run's error, the one a
 * prompt would have failed with, goes with the notification.
 */
const reportWorkEnded = (
  session: BridgeSession,
  failure: Option.Option<ShownFailure<RunFailureCode>>,
) =>
  Effect.sync(
    () =>
      void session.client.notify(workNotification, {
        sessionId: session.id,
        state: "idle",
        ...optionalProperty(
          "error",
          Option.getOrUndefined(
            Option.map(failure, (failed) => runFailedError(failed).toErrorResponse()),
          ),
        ),
      }),
  );

const stringifyJson = Function.flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);
const requestError = (message: string) => acp.RequestError.internalError(undefined, message);

/** Engine failure codes the editor gets explained; any other code is quoted as is. */
const ExplainedFailure = Schema.Literals([
  "unreachable",
  "engine_start_failed",
  "engine_address_taken",
  "login_required",
  "login_in_progress",
  "model_selection_required",
  "session_not_found",
  "worktree_rejected",
  "fork_point_missing",
]);
const failureMessages: Readonly<Record<typeof ExplainedFailure.Type, MessageDescriptor>> = {
  unreachable: msg`엔진에 연결하지 못했습니다. context-agent 엔진을 먼저 실행해 주십시오.`,
  engine_start_failed: msg`엔진을 자동으로 시작하지 못했습니다. context-agent 엔진을 직접 실행해 주십시오.`,
  engine_address_taken: msg`엔진의 주소에서 context-agent 엔진이 아닌 다른 서버가 답합니다. 그 서버를 끄거나 엔진 주소를 다른 포트로 바꿔 주십시오.`,
  login_required: msg`엔진이 지금 쓰는 모델 제공자에 로그인해야 합니다. 에디터의 로그인 방법으로 그 제공자에 로그인하거나 Context Agent에서 로그인해 주십시오.`,
  login_in_progress: msg`그 제공자의 다른 로그인이 아직 끝나지 않았습니다. 그 로그인을 마치거나 2분 뒤 다시 시도해 주십시오.`,
  model_selection_required: msg`Context Agent에서 모델을 선택해 주십시오.`,
  session_not_found: msg`그런 대화가 없습니다.`,
  worktree_rejected: msg`이 폴더는 그 프로젝트 저장소의 worktree가 아니라서 대화를 열 수 없습니다.`,
  fork_point_missing: msg`고른 메시지를 대화에서 찾지 못해 거기서 갈라 낼 수 없습니다.`,
};

/** The subscriptions an editor can sign the engine in to, by the names their logins show. */
const subscriptionNames: Readonly<Record<SubscriptionAccountProvider, string>> = {
  openai: "ChatGPT",
  anthropic: "Claude",
};
const decodeSubscription = Schema.decodeUnknownOption(SubscriptionAccountProvider);
/** How often a sign-in looks at its login while the browser page is open. */
const loginPollMs = 1_000;
/** Longest a sign-in waits for its browser; the engine's own login gives up after two minutes. */
const loginWaitMs = 150_000;

/**
 * The editor's error while the engine's current provider is not signed in. A subscription's is
 * auth-required, so the editor offers its sign-in (`authenticate`); an OpenAI-compatible endpoint
 * has none, and is registered in the engine.
 */
const signInRequired = (provider: ProviderId) =>
  Schema.is(SubscriptionAccountProvider)(provider)
    ? acp.RequestError.authRequired(
        { provider },
        i18n._(
          msg`${{ name: subscriptionNames[provider] }}에 로그인해야 합니다. 에디터의 로그인 방법으로 ${{ name: subscriptionNames[provider] }}에 로그인하거나 Context Agent에서 로그인해 주십시오.`,
        ),
      )
    : requestError(
        i18n._(
          msg`지금 쓰는 OpenAI 호환 엔드포인트에 연결할 수 없습니다. Context Agent에서 엔드포인트를 확인해 주십시오.`,
        ),
      );

/** How an ended login answers the editor's sign-in: only a completed one signed the engine in. */
const loginEnded = (name: string, login: AccountLoginState) =>
  Match.valueTags(login, {
    completed: () => Effect.void,
    idle: () => Effect.fail(requestError(i18n._(msg`${{ name }} 로그인이 취소됐습니다.`))),
    pending: () =>
      Effect.fail(
        requestError(
          i18n._(msg`${{ name }} 로그인이 2분 안에 끝나지 않아 멈췄습니다. 다시 시도해 주십시오.`),
        ),
      ),
    error: ({ error }) =>
      Effect.fail(
        requestError(
          error === "credential_unavailable"
            ? i18n._(
                msg`OS 키체인을 쓸 수 없어 ${{ name }} 로그인을 시작하지 못했습니다. 키체인을 확인한 뒤 다시 시도해 주십시오.`,
              )
            : i18n._(msg`${{ name }}에 로그인하지 못했습니다. 다시 시도해 주십시오.`),
        ),
      ),
  });

/** Why the bridge refused an editor's request itself, before or after asking the engine. */
const EditorRefusal = Schema.TaggedUnion({
  FolderNotFound: { cwd: Schema.String },
  /**
   * The folder cannot be opened as a project: the engine refused to register it, or it is a folder
   * no client opens automatically (a filesystem root, the home or the executable's folder).
   */
  ProjectNotRegistered: { root: Schema.String, reason: Schema.optional(Schema.String) },
  SessionNotOpen: {},
  /** The engine's run ended with an error; `detail` is the run's own error text, redacted. */
  RunFailed: {
    code: RunFailureCode,
    detail: Schema.NullOr(Schema.String),
  },
});

class EditorRequestRefused extends Schema.TaggedError<
  EditorRequestRefused,
  { readonly brand: unique symbol }
>()("EditorRequestRefused", { reason: EditorRefusal }) {}

const refusalMessage = EditorRefusal.match({
  FolderNotFound: ({ cwd }) => i18n._(msg`폴더를 찾을 수 없습니다: ${{ cwd }}`),
  ProjectNotRegistered: ({ root, reason }) =>
    isTruthy(reason)
      ? i18n._(msg`이 폴더는 프로젝트로 열 수 없습니다(${{ reason }}): ${{ root }}`)
      : i18n._(
          msg`등록된 프로젝트가 아닙니다. Context Agent에서 ${{ root }}를 먼저 추가해 주십시오.`,
        ),
  SessionNotOpen: () => i18n._(msg`그런 세션이 없습니다. 새로 시작하거나 다시 불러와 주십시오.`),
  RunFailed: ({ code }) => runFailureText[code],
});

/** A failed run as the editor receives it: the code's wording, and `{ code, detail }` as data. */
const runFailedError = (failure: ShownFailure<RunFailureCode>) =>
  acp.RequestError.internalError(
    { code: failure.code, detail: failure.detail },
    runFailureText[failure.code],
  );

/** The JSON-RPC error the editor receives. */
const explain = (
  redactor: SecretRedactor["Service"],
  error: Error,
): Effect.Effect<acp.RequestError> =>
  error instanceof acp.RequestError
    ? Effect.succeed(error)
    : Schema.is(EngineRequestFailed)(error)
      ? Effect.succeed(
          // A sign-in can fix it, so the editor hears auth-required and may offer one.
          error.code === "login_required"
            ? acp.RequestError.authRequired(undefined, i18n._(failureMessages.login_required))
            : requestError(
                Schema.is(ExplainedFailure)(error.code)
                  ? i18n._(failureMessages[error.code])
                  : i18n._(msg`엔진 요청이 실패했습니다: ${{ code: error.code }}`),
              ),
        )
      : Schema.is(EditorRequestRefused)(error)
        ? Effect.succeed(
            EditorRefusal.matchOrElse(error.reason, { RunFailed: runFailedError }, (reason) =>
              requestError(refusalMessage(reason)),
            ),
          )
        : // Anything else can quote a URL or a credential; its text goes out redacted.
          Effect.map(redactor.shownDetail(error.message), (detail) =>
            runFailedError({ code: "run_failed", detail }),
          );

/** Unwraps a rejected app call and fails with the editor's error for it. */
const toEditorError = (redactor: SecretRedactor["Service"]) => (failure: Error) => {
  // Promise callbacks reject with values of any kind.
  const error = Cause.isUnknownError(failure) ? failure.cause : failure;
  return Effect.flatMap(
    explain(redactor, error instanceof Error ? error : new Error(String(error))),
    Effect.fail,
  );
};

const isRefusal = Schema.is(Refusal);
const isCoded = Schema.is(Schema.Struct({ error: Schema.String }));

/** A failed chat API call as the engine's error: its refusal code, or an engine that was not reached. */
const engineRequestFailure = <E>(error: E) =>
  isRefusal(error)
    ? requestFailure({
        status: refusalStatus(error),
        code: error.error,
        reason: "RequestRejected",
      })
    : // A cross-site refusal, or a run log the engine could not read.
      isCoded(error)
      ? requestFailure({ status: 0, code: error.error, reason: "RequestRejected" })
      : requestFailure({ status: 0, code: "unreachable", reason: "TransportFailed" });

/** The approvals a run's last event says it waits for. */
const waitingFor = (event: AgUiEvent): Result.Result<PendingInterrupts, AgUiEvent> =>
  AgUiEvent.guards.RUN_FINISHED(event) &&
  event.outcome !== undefined &&
  RunResult.guards.interrupt(event.outcome)
    ? Result.succeed({ runId: event.runId, pending: event.outcome.interrupts })
    : Result.fail(event);

/** The call an approval asks about, as the editor shows it. */
const askedCall = Match.type<PendingInterrupts["pending"][number]>().pipe(
  Match.withReturnType<AskedCall>(),
  Match.discriminatorsExhaustive("reason")({
    tool_call: ({ toolCallId, metadata }) => ({
      toolCallId,
      toolName: metadata.toolName,
      argumentsJson: stringifyJson(metadata.input),
    }),
    approval_request: ({ metadata: { payload } }) => ({
      toolCallId: payload.toolCallId,
      toolName: payload.toolName,
      argumentsJson: payload.arguments,
      reason: payload.reason,
    }),
  }),
);

const decodeCommandScript = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ script: Schema.String })),
);

/**
 * What an approval request says besides its title, so that an editor shows what is asked and why:
 * the sh script the call would run, what such a script can reach, and the review's reason. Empty
 * for a call that has none of these.
 */
const approvalDetail = ({ toolName, argumentsJson, reason }: AskedCall) => {
  const script =
    toolName === runCommandSpec.name
      ? Option.map(decodeCommandScript(argumentsJson), (command) => command.script)
      : Option.none<string>();
  return [
    ...Option.toArray(script),
    ...(Option.isSome(script)
      ? [
          i18n._(
            msg({
              message:
                "사용자 권한으로 실행되며, 프로젝트 밖의 파일과 네트워크에도 닿을 수 있습니다.",
              comment:
                "Note of an approval request in the editor: what a host script can reach once approved",
            }),
          ),
        ]
      : []),
    ...(isTruthy(reason)
      ? [
          i18n._(
            msg({
              message: `묻는 이유: ${reason}`,
              comment:
                "Line of an approval request in the editor; {reason} is why the auto review asks the user",
            }),
          ),
        ]
      : []),
  ].join("\n\n");
};
const decodeTextResource = Schema.decodeUnknownOption(
  Schema.Struct({ uri: Schema.String, text: Schema.String }),
);

/** Editor prompt blocks as one user message. Resources are inlined with their URI. */
function promptText(blocks: readonly ContentBlock[]) {
  return blocks
    .map((block) =>
      Match.value(block).pipe(
        Match.discriminatorsExhaustive("type")({
          text: (part) => part.text,
          resource_link: (part) => `[${part.name}](${part.uri})`,
          resource: (part) =>
            Option.match(decodeTextResource(part.resource), {
              onNone: () => `[resource ${part.resource.uri}]`,
              onSome: (resource) =>
                `\n<resource uri="${resource.uri}">\n${resource.text}\n</resource>\n`,
            }),
          image: () => "",
          audio: () => "",
        }),
      ),
    )
    .join("");
}

const instructionTags = [
  ["<t3_code_instructions>", "</t3_code_instructions>"],
  ["<t3_code_orchestration_instructions>", "</t3_code_orchestration_instructions>"],
] as const;

/**
 * The instructions t3code wrapped around a text block, when it sent them: the text between
 * `<t3_code_instructions>` (or `<t3_code_orchestration_instructions>`) and its closing tag before
 * `<user_request>`.
 */
function blockEditorInstructions(text: string): Option.Option<string> {
  const tag = instructionTags.find(([open]) => text.startsWith(open));
  if (tag === undefined) return Option.none();
  const [open, close] = tag;
  const closeAt = text.indexOf(close, open.length);
  const requestAt = text.indexOf("<user_request>", closeAt);
  if (closeAt < 0 || requestAt < 0) return Option.none();
  const inner = text.slice(open.length, closeAt).trim();
  return inner.length === 0 ? Option.none() : Option.some(inner);
}

/** The instructions t3code wrapped around the prompt's blocks, when this prompt carried them. */
const editorInstructionsIn = (blocks: readonly ContentBlock[]): Option.Option<string> =>
  Option.firstSomeOf(
    blocks.flatMap((block) => (block.type === "text" ? [blockEditorInstructions(block.text)] : [])),
  );

/**
 * t3code wraps its prompt with guidance instructions: the client sends
 * `<t3_code_instructions>\n<안내문>\n</t3_code_instructions>\n\n<user_request>\n<프롬프트>\n</user_request>`
 * (or the `<t3_code_orchestration_instructions>` variant). The user message is the text inside
 * `<user_request>`, not the wrapper.
 */
function unwrapUserRequest(text: string) {
  if (
    !text.startsWith("<t3_code_instructions>") &&
    !text.startsWith("<t3_code_orchestration_instructions>")
  ) {
    return text;
  }
  const openEnd = text.indexOf("<user_request>");
  const close = text.indexOf("</user_request>");
  if (openEnd < 0 || close < 0 || close < openEnd) return text;
  const inner = text.slice(openEnd + "<user_request>".length, close);
  return inner.replace(/^\n/, "").replace(/\n$/, "");
}

/**
 * Whether a text block is context t3code puts beside the user's message rather than the message:
 * an engine note (`<external_…>`, sent in front of it) or its runtime instructions (`<runtime_info>`,
 * sent after it). Like t3code's instructions, they are not saved as what the user said.
 */
const isEditorContext = (text: string) => /^\s*<(?:external_[\w.-]+|runtime_info)[\s>]/u.test(text);

/**
 * The user's message of a prompt: its blocks without t3code's context, each text block unwrapped
 * from t3code's instructions.
 */
function userMessageText(blocks: readonly ContentBlock[]) {
  return promptText(
    blocks.flatMap((block): ContentBlock[] =>
      block.type !== "text"
        ? [block]
        : isEditorContext(block.text)
          ? []
          : [{ ...block, text: unwrapUserRequest(block.text) }],
    ),
  );
}

/**
 * What the client may ask with a session, under `_meta["context-agent"]`: the title it named for
 * the conversation and the model its thread runs on. Anything undecodable is ignored.
 */
const SessionSettings = Schema.Struct({
  title: Schema.optional(Schema.NonEmptyString),
  model: Schema.optional(ModelSelectionInput),
  permissionMode: Schema.optional(PermissionMode),
});
/**
 * The message a fork goes through, as the editor names it in `session/fork` `_meta`: the id
 * {@link messageIdUpdate} told for the turn. None forks the whole conversation.
 */
const decodeForkPoint = Schema.decodeUnknownOption(
  Schema.Struct({ "context-agent": Schema.Struct({ throughMessageId: Schema.NonEmptyString }) }),
);

/**
 * The skills the editor turned off for the conversation, under `_meta["context-agent"]` of
 * `session/new`, `session/load` and `session/fork` (t3code's skill settings). None when the editor
 * says nothing of them, and the conversation keeps the list it had.
 */
const decodeDisabledSkills = Schema.decodeUnknownOption(
  Schema.Struct({
    "context-agent": Schema.Struct({ disabledSkills: Schema.Array(Schema.String) }),
  }),
);

/**
 * Tells the editor the engine's id for the message a prompt sent. ACP has no update of its own for
 * it, so it rides on a session info update, under `_meta["context-agent"].userMessageId`; a fork
 * from that turn names it back.
 */
const messageIdUpdate = (messageId: string): SessionUpdate => ({
  sessionUpdate: "session_info_update",
  _meta: { "context-agent": { userMessageId: messageId } },
});

/** The tools whose call gives a subagent work. */
const subagentStartingTools: ReadonlyArray<string> = [
  "run_subagent",
  "resume_subagent",
] satisfies ReadonlyArray<(typeof subagentToolNames)[number]>;

/** The part of a subagent call's receipt that names the subagent; a refused call has none. */
const decodeSubagentReceipt = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literal("running"),
      subagentId: Schema.NonEmptyString,
      agent: Schema.NullOr(Schema.String),
    }),
  ),
);
const decodeSubagentRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ request: Schema.String })),
);

/**
 * Marks a tool call that gives a subagent work, under `_meta["context-agent"].subagent`: which
 * subagent took it once the call's result names it, null until then and when none did. The editor
 * reads the subagent's own conversation from the engine by that id. Every update of the call carries
 * it, as an editor may keep only the latest `_meta`. Empty for every other tool.
 */
const subagentCallMeta = (
  call: Option.Option<{ readonly name: string; readonly args: string }>,
  result: Option.Option<string>,
): Pick<ToolCallUpdate, "_meta"> =>
  Option.match(
    Option.filter(call, ({ name }) => Arr.contains(subagentStartingTools, name)),
    {
      onNone: () => ({}),
      onSome: ({ args }) => ({
        _meta: {
          "context-agent": {
            subagent: result.pipe(
              Option.flatMap(decodeSubagentReceipt),
              Option.map((receipt) => ({
                id: receipt.subagentId,
                agent: receipt.agent,
                // A retry (`resume_subagent`) names no request of its own.
                request: Option.getOrNull(
                  Option.map(decodeSubagentRequest(args), ({ request }) => request),
                ),
              })),
              Option.getOrNull,
            ),
          },
        },
      }),
    },
  );

const sessionSettings = (params: NewSessionRequest) => {
  const decoded = Option.getOrNull(
    Schema.decodeUnknownOption(SessionSettings)(params._meta?.["context-agent"]),
  );
  return decoded ?? {};
};

const decodePermissionMode = Schema.decodeUnknownOption(PermissionMode);
const decodeSelectValue = Schema.decodeUnknownOption(Schema.String);

const NamedValues = Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }));
/** ACP's wire shapes of the MCP servers the engine attaches. A stdio entry carries no `type`. */
const decodeHttpServer = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("http"),
    name: Schema.String,
    url: Schema.String,
    headers: NamedValues,
  }),
);
const decodeStdioServer = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String,
    command: Schema.String,
    args: Schema.Array(Schema.String),
    env: NamedValues,
  }),
);

/**
 * The MCP servers of an ACP request as the engine attaches them: stdio and HTTP ones. The bridge
 * advertises HTTP (`mcpCapabilities.http`), not SSE or ACP-transport servers, so an entry of
 * those kinds is left out. A server named in `own` is the editor's own (`EditorMcpServer.own`).
 */
const attachableServers = (
  servers: ReadonlyArray<McpServer>,
  own: ReadonlyArray<string>,
): ReadonlyArray<EditorMcpServer> =>
  servers.flatMap((server) =>
    decodeHttpServer(server).pipe(
      Option.map(({ name, url, headers }): EditorMcpServer =>
        EditorMcpServer.cases.http.make({ name, url, headers, own: own.includes(name) }),
      ),
      Option.orElse(() =>
        Option.map(decodeStdioServer(server), ({ name, command, args, env }): EditorMcpServer =>
          EditorMcpServer.cases.stdio.make({ name, command, args, env, own: own.includes(name) }),
        ),
      ),
      Option.toArray,
    ),
  );

/** The permission modes as an editor's mode picker shows them, strictest first. */
const modeTexts: Readonly<
  Record<
    PermissionMode,
    { readonly name: MessageDescriptor; readonly description: MessageDescriptor }
  >
> = {
  supervised: {
    name: msg({ message: "모든 변경 묻기", comment: "Permission mode `supervised`, in an editor" }),
    description: msg`파일 수정과 명령을 실행하기 전에 매번 묻습니다.`,
  },
  ask: {
    name: msg({ message: "매번 묻기", comment: "Permission mode `ask`, in an editor" }),
    description: msg`프로젝트 안 파일 수정은 바로 하고, 명령과 프로젝트 밖 변경은 매번 묻습니다.`,
  },
  auto: {
    name: msg({ message: "자동 판단", comment: "Permission mode `auto`, in an editor" }),
    description: msg`검토가 통과시킨 호출은 바로 실행하고, 판단하기 어려운 호출만 묻습니다.`,
  },
  full: {
    name: msg({ message: "전체 권한", comment: "Permission mode `full`, in an editor" }),
    description: msg`묻지 않고 실행합니다. 경로와 자격 증명 보호는 그대로입니다.`,
  },
};

/** The modes a session offers and the one its runs work under now. */
const sessionModes = (
  session: { readonly permissionMode: PermissionMode | null },
  project: ProjectSummary,
): acp.SessionModeState => ({
  currentModeId: session.permissionMode ?? project.permissionMode,
  availableModes: PermissionMode.literals.map((id) => ({
    id,
    name: i18n._(modeTexts[id].name),
    description: i18n._(modeTexts[id].description),
  })),
});

/**
 * The commands an editor's composer offers. Each stands for an action of the engine's own page, so
 * the command's text is not a message to the model.
 */
const commandTexts = {
  goal: {
    description: msg`이루려는 것을 적으면 Goal 모드로 일합니다. pause, resume, clear로 Goal을 멈추거나 잇습니다.`,
    hint: msg`이루려는 것, 또는 pause, resume, clear`,
  },
  execute: { description: msg`Plan을 승인하고 보드를 시작합니다.`, hint: null },
  chat: { description: msg`Goal 모드에서 나와 Chat 모드로 돌아갑니다.`, hint: null },
  compact: { description: msg`모델이 읽는 대화를 줄입니다. 메모리는 지우지 않습니다.`, hint: null },
  board: {
    description: msg`Goal 보드를 보고 Goal 태스크, 판단, 보드를 고칩니다. 모델을 부르지 않습니다.`,
    hint: msg`show, add, edit, move, suspend, resume, approve, cancel, answer, close… (낱말 없이 보내면 전체 목록)`,
  },
  image: {
    description: msg`적은 대로 이미지를 만듭니다. 유료이며 만들기 전에 묻습니다.`,
    hint: msg`만들 이미지 설명`,
  },
} as const satisfies Record<
  string,
  { readonly description: MessageDescriptor; readonly hint: MessageDescriptor | null }
>;
type CommandName = keyof typeof commandTexts;
const isCommandName = (name: string): name is CommandName => Object.hasOwn(commandTexts, name);

const availableCommands = (): SessionUpdate => ({
  sessionUpdate: "available_commands_update",
  availableCommands: Struct.keys(commandTexts).map((name) => {
    const { description, hint } = commandTexts[name];
    return {
      name,
      description: i18n._(description),
      ...optionalProperty("input", hint === null ? undefined : { hint: i18n._(hint) }),
    };
  }),
});

/** A prompt that is one of the commands: its name and the rest of the line. */
const commandOf = (text: string) =>
  Option.flatMap(Option.fromNullishOr(/^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(text.trim())), (found) =>
    Option.map(Option.liftPredicate(found[1] ?? "", isCommandName), (name) => ({
      name,
      argument: (found[2] ?? "").trim(),
    })),
  );

/** The rest of a `/goal --stage` argument; none when the argument does not start with the flag. */
const stagedText = (argument: string) =>
  Option.map(Option.fromNullishOr(/^--stage(?:\s+([\s\S]*))?$/.exec(argument)), (found) =>
    (found[1] ?? "").trim(),
  );

/** What a command comes to: words for the editor, or a message the model answers. */
type CommandReply = Data.TaggedEnum<{
  Said: { readonly text: string };
  Sent: { readonly message: string };
}>;
const CommandReply = Data.taggedEnum<CommandReply>();
const said = (text: string): CommandReply => CommandReply.Said({ text });

/**
 * A conversation's Goal as an editor's goal line shows it: what it is after and how it stands.
 * None for a plain conversation, a Goal not written yet, or one that was stopped.
 */
const goalLine = ({ goalState, execution }: RunSummary) => {
  const goal = goalState.phase === "chat" ? null : goalState.goal;
  const objective = goal?.statement.trim() ?? "";
  if (goal === null || goal.status === "failed" || objective.length === 0) return null;
  return {
    objective,
    status:
      goal.status === "paused"
        ? "paused"
        : goal.status === "completed"
          ? "complete"
          : execution?._tag === "blocked"
            ? "blocked"
            : "active",
  } as const;
};

/** The board column a Goal task stands in, as an editor's plan shows a step. */
const planEntryStatus = (status: string): acp.PlanEntryStatus =>
  status === "done"
    ? "completed"
    : status === "backlog" || status === "ready"
      ? "pending"
      : "in_progress";

/** The conversation's Plan as an editor's plan list: its Goal tasks in order; none in Chat mode. */
const planEntries = ({ goalState }: RunSummary): ReadonlyArray<acp.PlanEntry> =>
  goalState.phase === "chat" || goalState.plan === null
    ? []
    : goalState.plan.goalTasks.map((goalTask) => ({
        content: goalTask.title,
        priority: "medium",
        status: planEntryStatus(goalTask.status),
      }));

/** The ids the editor keeps the conversation's two plans under; a newer one replaces the older. */
const taskListId = "context-agent/goal-tasks";
const planGoalTaskId = "context-agent/plan";

const bullets = (lines: ReadonlyArray<string>) => lines.map((line) => `- ${line}`).join("\n");

/**
 * The Plan as a document for the editor's plan Goal task, while it waits for the user's approval: what
 * it is for, its Goal tasks with what finishes each, its risks and open questions, and how to approve
 * it. None once the board runs it, and none in Chat mode.
 */
const planDocument = ({ goalState }: RunSummary): string | null => {
  const { plan, goal } = goalState;
  if (goalState.phase === "chat" || plan === null || plan.goalTasks.length === 0) return null;
  if (plan.status !== "draft" && plan.status !== "ready") return null;
  const title = goal?.statement.trim() ?? "";
  const goalTasks = plan.goalTasks
    .map((goalTask, index) =>
      [
        `${index + 1}. **${goalTask.title}**: ${goalTask.description}`,
        ...goalTask.acceptanceCriteria.map((criterion) => `   - ${criterion}`),
      ].join("\n"),
    )
    .join("\n");
  return [
    `# ${title.length > 0 ? title : i18n._(msg`Plan`)}`,
    plan.summary,
    `## ${i18n._(msg`Goal task`)}\n\n${goalTasks}`,
    ...(plan.risks.length > 0 ? [`## ${i18n._(msg`위험`)}\n\n${bullets(plan.risks)}`] : []),
    ...(plan.openQuestions.length > 0
      ? [`## ${i18n._(msg`정해야 할 것`)}\n\n${bullets(plan.openQuestions)}`]
      : []),
    i18n._(
      msg`이 Plan으로 진행하려면 \`/execute\`를 보내십시오. 고칠 것이 있으면 말씀해 주십시오.`,
    ),
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");
};

const decodeContextView = Schema.decodeUnknownOption(ContextView);
const decodeCompactionReport = Schema.decodeUnknownOption(CompactionReport);
const decodeCallOutput = Schema.decodeUnknownOption(CallOutput);

/**
 * A tool's result says it failed when it is JSON with an `error` text, as the model reads it:
 * the code, and the failure's tag and words when it gives them.
 */
const decodeToolFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.String,
      cause: Schema.optionalKey(Schema.String),
      detail: Schema.optionalKey(Schema.String),
    }),
  ),
);

/**
 * Why the engine keeps a left message the bridge takes back: a run has read it after all, the next
 * turn is taking it, or it is gone already. Nothing is left to withdraw then.
 */
const KeptMessage = Schema.Literals([
  "queued_message_delivered",
  "queued_message_reserved",
  "queued_message_not_found",
]);

/** The ACP kinds of a call that changes files, which an editor such as t3code shows as a change. */
const fileChangeKinds: ReadonlyArray<ToolKind> = ["edit", "delete", "move"];

const requesterLabel = ({ name }: { readonly name: string | null }) =>
  isTruthy(name)
    ? i18n._(
        msg({
          message: msg`서브에이전트 ${{ name }}`,
          comment: "Who asks for an approval: a named helper agent the session started",
        }),
      )
    : i18n._(
        msg({
          message: "일회성 서브에이전트",
          comment: "Who asks for an approval: a helper agent started for one task, without a name",
        }),
      );

const approvalTitle = (call: AskedCall, view: ToolView) =>
  Option.match(Option.fromNullishOr(call.requester), {
    onNone: () => view.title,
    onSome: (requester) => `${requesterLabel(requester)}: ${view.title}`,
  });

/** What each agent a Goal's board starts does, as the editor's list of agents at work names it. */
const boardAgentRoles = {
  goal_task: msg({
    message: "Goal 태스크 작업",
    comment: "An agent at work on a Goal task of the Goal's board",
  }),
  goal_task_verify: msg({
    message: "Goal 태스크 검증",
    comment: "An agent at work checking a Goal task's work",
  }),
  expected_result_verify: msg({
    message: "기대 결과 검증",
    comment: "An agent at work verifying one of the Goal's expected results",
  }),
  goal_verify: msg({
    message: "Goal 검증",
    comment: "An agent at work checking the whole Goal branch before it merges",
  }),
  goal_merge: msg({
    message: "Goal 브랜치 충돌 해결",
    comment: "An agent at work resolving conflicts between the Goal branch and the user's",
  }),
} satisfies Record<BoardAgentRole, MessageDescriptor>;

/**
 * How the editor's list of agents at work names one: a board agent by its role and the title of
 * its Goal task when it has one, any other agent as an approval it asks for names it.
 */
const agentAtWorkTitle = (agent: SubagentStatusView) =>
  Option.match(Option.fromNullishOr(agent.board), {
    onNone: () => requesterLabel(agent),
    onSome: ({ role, goalTaskTitle }) => {
      const work = i18n._(boardAgentRoles[role]);
      return isTruthy(goalTaskTitle)
        ? i18n._(
            msg({
              message: msg`${{ work }}: ${{ goalTaskTitle }}`,
              comment: "An agent at work on a Goal task: what it does, then the Goal task's title",
            }),
          )
        : work;
    },
  });

/** What the editor shows of a saved message's part; nothing for the parts it does not show. */
const replayed = (message: ChatMessage) =>
  MessagePart.matchOrElse(
    {
      text: ({ content }): ReadonlyArray<SessionUpdate> => [
        {
          sessionUpdate: message.role === "user" ? "user_message_chunk" : "agent_message_chunk",
          content: { type: "text", text: content },
          messageId: message.id,
        },
      ],
      "tool-call": (call): ReadonlyArray<SessionUpdate> => {
        const view = toolView(call.name);
        return [
          {
            sessionUpdate: "tool_call",
            toolCallId: call.id,
            title: toolTitle(call.name, call.arguments),
            kind: view.kind,
            status: "completed",
            rawInput: toolRawInput(call.name, call.arguments),
          },
        ];
      },
    },
    (): ReadonlyArray<SessionUpdate> => [],
  );

const makeAcpAgent = Effect.fnUntraced(function* (options: AcpAgentOptions) {
  const {
    api,
    openUrl = (url: string) => Effect.sync(() => openInBrowser(url)),
    storageFolder,
  } = options;
  const redactor = yield* SecretRedactor;
  const crypto = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const editorError = toEditorError(redactor);
  /** Whether the editor said at initialize that it answers approvals outside a prompt. */
  const asksOutsidePrompt = yield* Ref.make(false);
  /** Whether the editor said at initialize that it shows compactions. */
  const showsCompaction = yield* Ref.make(false);
  /** The editor's own MCP servers it named at initialize (`OwnMcpServers`). */
  const ownMcpServers = yield* Ref.make<ReadonlyArray<string>>([]);
  const sessions = yield* Ref.make(HashMap.empty<string, BridgeSession>());
  const sessionOf = (sessionId: string) => Effect.map(Ref.get(sessions), HashMap.get(sessionId));

  // The SDK sends the notification on its own; the run does not wait for it.
  const notify = (turn: PromptTurn, sessionId: string, update: SessionUpdate) =>
    Effect.sync(
      () => void turn.client.notify(acp.methods.client.session.update, { sessionId, update }),
    );
  const callOf = (turn: PromptTurn, toolCallId: string) =>
    Effect.map(Ref.get(turn.calls), HashMap.get(toolCallId));

  /** The file a call changes, inside the folder the conversation runs in. */
  const changeIn = (session: BridgeSession, name: string, argumentsJson: string) =>
    Option.flatMap(fileChangeOf(name, argumentsJson), (change) =>
      Option.map(changedPath(change, session.root), (path) => ({ change, path })),
    );

  /**
   * A file as the model reads it, with secrets hidden, when it is UTF-8 text small enough to show
   * whole; none for anything else, a missing file included.
   */
  const fileText = (absolute: string): Effect.Effect<Option.Option<FileText>> =>
    Effect.gen(function* () {
      const info = yield* fileSystem.stat(absolute);
      if (info.type !== "File" || Number(info.size) > maxDiffFileBytes)
        return Option.none<FileText>();
      const bytes = yield* fileSystem.readFile(absolute);
      const text = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        catch: () => new Cause.UnknownError(undefined, "not UTF-8 text"),
      });
      const sha256 = Hex.encode(yield* digest.digest(Digest.sha256, bytes));
      const shown = yield* redactor.redactText(text);
      return Option.some({ text: shown.text, sha256 });
    }).pipe(Effect.orElseSucceed(() => Option.none<FileText>()));

  /**
   * Every model the engine can run, as the editor's model picker offers them, and the model the engine
   * has selected: each signed-in subscription's model list, then each registered compatible
   * endpoint's, as the t3code fork lists them. A model list that fails or does not answer in time is
   * left out, so the listing never fails a request.
   */
  const listModels = Effect.gen(function* () {
    const bounded = <A>(request: Effect.Effect<A, EngineRequestFailed>) =>
      request.pipe(
        Effect.timeoutOption(modelListWaitMs),
        Effect.orElseSucceed(() => Option.none<A>()),
      );
    const subscriptions = Effect.forEach(
      SubscriptionAccountProvider.literals,
      (provider) =>
        Effect.map(
          bounded(api.models({ provider })),
          Option.map((modelList) => ({
            modelList,
            endpoint: Option.none<{ id: string; label: string }>(),
          })),
        ),
      { concurrency: "unbounded" },
    );
    const endpoints = Effect.flatMap(bounded(api.compatibleEndpoints), (answer) =>
      Effect.forEach(
        Option.match(answer, { onNone: () => [], onSome: ({ accounts }) => accounts }),
        (account) =>
          Effect.map(
            bounded(api.models({ provider: "openai-compatible", account: account.id })),
            Option.map((modelList) => ({ modelList, endpoint: Option.some(account) })),
          ),
        { concurrency: "unbounded" },
      ),
    );
    const answered = (yield* Effect.all([subscriptions, endpoints], { concurrency: "unbounded" }))
      .flat()
      .flatMap(Option.toArray);
    return {
      models: answered.flatMap(offeredModels),
      // The engine runs on one provider; only that provider's model list names its selection.
      selected: Option.fromNullishOr(
        answered.find(({ modelList }) => modelList.selected !== null)?.modelList.selected,
      ),
    };
  });

  /**
   * The model pickers of a conversation: its own model, or the engine's selected one when it has
   * none. None when no model is known.
   */
  const configOptionsOf = (
    modelList: Effect.Success<typeof listModels>,
    own: SessionModel | null | undefined,
  ) =>
    modelOptions({
      models: modelList.models,
      current: Option.orElse(Option.fromNullishOr(own), () => modelList.selected),
    });

  /**
   * The model pickers for the answer that opens a session, from the listing started with it: in
   * the answer when the listing is ready by then, else sent as an update once it is.
   */
  const openingOptions = Effect.fnUntraced(function* (
    listing: Fiber.Fiber<Effect.Success<typeof listModels>>,
    client: AgentContext,
    sessionId: string,
    own: SessionModel | null | undefined,
  ) {
    const ready = yield* Fiber.join(listing).pipe(Effect.timeoutOption(modelListGraceMs));
    if (Option.isSome(ready)) {
      const options = configOptionsOf(ready.value, own);
      return optionalProperty("configOptions", options.length === 0 ? undefined : options);
    }
    // The editor knows the session once it has the answer, which goes out before this update.
    yield* listing.pipe(
      Fiber.join,
      Effect.flatMap((modelList) => {
        const options = configOptionsOf(modelList, own);
        return Effect.when(
          Effect.sync(
            () =>
              void client.notify(acp.methods.client.session.update, {
                sessionId,
                update: { sessionUpdate: "config_option_update", configOptions: options },
              }),
          ),
          Effect.succeed(options.length > 0),
        );
      }),
      Effect.forkDetach,
    );
    return {};
  });

  /** A diff as the content of a tool call. */
  const diffContent = (diff: Option.Option<acp.Diff>): Array<ToolCallContent> | undefined =>
    Option.match(diff, {
      onNone: () => undefined,
      onSome: (shown) => [{ type: "diff", ...shown }],
    });

  const textContent = (text: string): Array<ToolCallContent> =>
    text === "" ? [] : [{ type: "content", content: { type: "text", text } }];

  /** What the editor is told of an event of the engine's own; most tell it nothing. */
  const customUpdate = (
    name: string,
    value: JsonValue,
    showsCompactions: boolean,
  ): Option.Option<SessionUpdate> =>
    Match.value(name).pipe(
      // The context meter: how much of the model's window the latest request filled, and how much
      // it fills before the engine compacts the conversation, which ACP has no field for.
      Match.when(contextUsageEvent, () =>
        Option.flatMap(
          decodeContextView(value),
          ({ usedTokens, windowTokens, leaveOutAtTokens, promptCacheExpiresAt }) =>
            Option.map(Option.fromNullishOr(usedTokens), (used): SessionUpdate => ({
              sessionUpdate: "usage_update",
              used,
              size: windowTokens,
              _meta: {
                "context-agent": {
                  autoCompactThreshold: leaveOutAtTokens,
                  ...optionalProperty("promptCacheExpiresAt", promptCacheExpiresAt),
                },
              },
            })),
        ),
      ),
      Match.when(compactionEvent, () =>
        Option.map(
          Option.filter(decodeCompactionReport(value), () => showsCompactions),
          ({ id, status }): SessionUpdate => ({
            sessionUpdate: "compaction_update",
            compactionId: id,
            status,
          }),
        ),
      ),
      Match.when(callOutputEvent, () =>
        Option.map(decodeCallOutput(value), ({ toolCallId, text }): SessionUpdate => ({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "in_progress",
          content: textContent(text),
        })),
      ),
      Match.orElse(() => Option.none()),
    );

  /** Streams the engine's run events to the editor as session updates. */
  const forward = (session: BridgeSession, turn: PromptTurn) =>
    AgUiEvent.matchOrElse(
      {
        TEXT_MESSAGE_CONTENT: ({ delta, messageId }) =>
          notify(turn, session.id, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: delta },
            messageId,
          }),
        TOOL_CALL_START: ({ toolCallId, toolCallName }) => {
          const view = toolView(toolCallName);
          return Ref.update(
            turn.calls,
            HashMap.set(toolCallId, { name: toolCallName, args: "", before: Option.none() }),
          ).pipe(
            Effect.andThen(
              notify(turn, session.id, {
                sessionUpdate: "tool_call",
                toolCallId,
                title: view.title,
                kind: view.kind,
                status: "pending",
                ...subagentCallMeta(Option.some({ name: toolCallName, args: "" }), Option.none()),
              }),
            ),
          );
        },
        TOOL_CALL_ARGS: ({ toolCallId, delta }) =>
          Ref.update(turn.calls, (calls) =>
            HashMap.modify(calls, toolCallId, (call) => ({ ...call, args: call.args + delta })),
          ),
        TOOL_CALL_END: ({ toolCallId }) =>
          Effect.gen(function* () {
            const call = yield* callOf(turn, toolCallId);
            const args = Option.match(call, {
              onNone: () => "",
              onSome: (started) => started.args,
            });
            const changed = Option.flatMap(call, ({ name }) => changeIn(session, name, args));
            // Read now, before the tool may have run: a change of an existing file is shown from
            // this read once it proves to be the file the change started from.
            const before = Option.flatten(
              yield* Effect.transposeOption(Option.map(changed, ({ path }) => fileText(path))),
            );
            yield* Ref.update(turn.calls, (calls) =>
              HashMap.modify(calls, toolCallId, (started) => ({ ...started, before })),
            );
            const content = diffContent(
              Option.flatMap(changed, ({ change, path }) =>
                provenDiff({ change, path, before, after: Option.none() }),
              ),
            );
            yield* notify(turn, session.id, {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "in_progress",
              // The path, command, query or skill makes a better title than the tool name alone.
              ...Option.match(call, {
                onNone: () => ({ rawInput: args }),
                onSome: ({ name }) => ({
                  title: toolTitle(name, args),
                  rawInput: toolRawInput(name, args),
                }),
              }),
              locations: toolLocations(args, session.root),
              ...optionalProperty("content", content),
              ...subagentCallMeta(call, Option.none()),
            });
          }),
        TOOL_CALL_RESULT: ({ toolCallId, content }) =>
          Effect.gen(function* () {
            const failure = decodeToolFailure(content);
            const started = yield* callOf(turn, toolCallId);
            const call = Option.filter(started, () => Option.isNone(failure));
            const result = toolResultView(
              Option.match(started, { onNone: () => "", onSome: ({ name }) => name }),
              content,
            );
            // A file the call changed shows as the change it made, read back from the file now.
            const diff = yield* Effect.transposeOption(
              Option.flatMap(call, ({ name, args, before }) =>
                Option.map(changeIn(session, name, args), ({ change, path }) =>
                  Effect.map(fileText(path), (after) =>
                    provenDiff({ change, path, before, after }),
                  ),
                ),
              ),
            );
            // A failed or declined change of files changed nothing. Its failure is shown as text,
            // and also given as the call's raw output: t3code takes any text of a file-changing
            // call without one for its patch.
            const failedChange = Option.filter(failure, () =>
              Option.exists(started, ({ name }) =>
                Arr.contains(fileChangeKinds, toolView(name).kind),
              ),
            );
            yield* notify(turn, session.id, {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: Option.isSome(failure) || result.failed ? "failed" : "completed",
              content: diffContent(Option.flatten(diff)) ?? textContent(result.text),
              ...optionalProperty(
                "rawOutput",
                Option.getOrUndefined(Option.orElse(failedChange, () => result.rawOutput)),
              ),
              ...subagentCallMeta(started, Option.some(content)),
            });
          }),
        // What the model thought before it answered, shown apart from the answer.
        REASONING_MESSAGE_CONTENT: ({ delta, messageId }) =>
          notify(turn, session.id, {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: delta },
            messageId,
          }),
        CUSTOM: ({ name, value }) =>
          Effect.flatMap(Ref.get(showsCompaction), (showsCompactions) =>
            Option.match(customUpdate(name, value, showsCompactions), {
              onNone: () => Effect.void,
              onSome: (update) => notify(turn, session.id, update),
            }),
          ),
        // The engine hid secrets in the message before sending it.
        RUN_ERROR: ({ code, message }) =>
          Ref.set(turn.failure, Option.some({ code: runFailureCodeOf(code), detail: message })),
      },
      () => Effect.void,
    );

  /** The engine's chat API. Its calls go through the bridge's fetch (`withEngineFetch`). */
  const { chat } = yield* HttpApiClient.make(ChatApi, { baseUrl: api.baseUrl });
  const { events } = yield* HttpApiClient.make(ChangeEventsApi, { baseUrl: api.baseUrl });
  const withEngineFetch = Effect.provideService(FetchHttpClient.Fetch, api.fetcher);
  /**
   * Every saved message of a conversation, oldest first. A page holds at most `maxPageSize`
   * messages, the newest first; each page names the one before it, until the first.
   */
  const savedMessages = (session: string) => {
    const pagesFrom = (
      before: string | undefined,
      later: ReadonlyArray<ReadonlyArray<ChatMessage>>,
    ): Effect.Effect<ReadonlyArray<ChatMessage>, ReturnType<typeof engineRequestFailure>> =>
      chat
        .snapshot({
          params: { session },
          query: { limit: maxPageSize, ...optionalProperty("before", before) },
        })
        .pipe(
          withEngineFetch,
          Effect.mapError(engineRequestFailure),
          Effect.flatMap(({ messages, older }) =>
            older === null
              ? Effect.succeed([messages, ...later].flat())
              : pagesFrom(older, [messages, ...later]),
          ),
        );
    return pagesFrom(undefined, []);
  };
  /** Completed once the editor's connection has closed; what the bridge follows for it stops. */
  const disconnected = yield* Deferred.make<void>();

  /** Notes that the editor has had all it will get of a run: all of it, or all the engine can give. */
  const markRead = (session: BridgeSession, runId: string) =>
    Ref.update(session.forwarded, (last) =>
      Option.some({ runId, after: afterIn(last, runId), readToEnd: true }),
    );

  /** A run's events from where they last reached the editor. */
  const eventsFromLast = (session: BridgeSession, runId: string) =>
    Effect.gen(function* () {
      const after = Option.getOrUndefined(afterIn(yield* Ref.get(session.forwarded), runId));
      return yield* chat.join({
        params: { session: session.id, run: runId },
        query: optionalProperty("after", after),
      });
    }).pipe(
      withEngineFetch,
      // The engine sends a quiet run's headers with its next event, so Node's fetch gives up on
      // joining one after 5 minutes too. The run is lost only when the engine itself does not answer.
      Effect.retry({
        while: (error) =>
          HttpClientError.isHttpClientError(error) &&
          Predicate.isTagged(error.reason, "TransportError")
            ? Effect.map(launch.addressAnswer(api), (answer) => answer === "engine")
            : Effect.succeed(false),
        schedule: Schedule.spaced(rejoinDelayMs),
      }),
    );
  type RunEvents = Effect.Success<ReturnType<typeof eventsFromLast>>;

  /**
   * A run's events, joined again each time their stream is cut off. The run goes on in the engine
   * meanwhile: Node's fetch alone drops a stream that is quiet for 5 minutes, as one is while a
   * long command prints nothing. An engine that no longer answers fails the stream.
   */
  const throughCuts = (
    session: BridgeSession,
    runId: string,
    events: RunEvents,
  ): Stream.Stream<
    RunEvent,
    Stream.Error<RunEvents> | Effect.Error<ReturnType<typeof eventsFromLast>>
  > =>
    events.pipe(
      Stream.catchIf(HttpClientError.isHttpClientError, () =>
        eventsFromLast(session, runId).pipe(
          Effect.delay(rejoinDelayMs),
          Effect.map((rest) => throughCuts(session, runId, rest)),
          Stream.unwrap,
        ),
      ),
    );

  /**
   * Forwards a run's events and notes how far they got; the approvals the run ends waiting for.
   * Each event is forwarded and noted in one step a handover cannot cut in two, so whoever reads
   * the run on neither skips it nor sends it again.
   */
  const forwardRun = (session: BridgeSession, turn: PromptTurn, runId: string, events: RunEvents) =>
    Effect.gen(function* () {
      const waiting = yield* throughCuts(session, runId, events).pipe(
        Stream.tap(({ id, data }) =>
          Effect.uninterruptible(
            Effect.andThen(
              forward(session, turn)(data),
              Ref.set(
                session.forwarded,
                Option.some({ runId, after: Option.some(id), readToEnd: false }),
              ),
            ),
          ),
        ),
        Stream.map(({ data }) => data),
        Stream.filterMap(waitingFor),
        Stream.runLast,
      );
      yield* markRead(session, runId);
      return waiting;
    });

  /** Starts one run of the conversation: its id, and its events, none of them read yet. */
  const startRun = Effect.fn("AcpAgent.startRun")(
    function* (session: BridgeSession, input: Omit<RunInput, "runId">) {
      const runId = yield* crypto.uuidV7();
      const editorInstructions = Option.getOrUndefined(yield* Ref.get(session.editorInstructions));
      const forwardedProps =
        editorInstructions === undefined && input.forwardedProps === undefined
          ? undefined
          : {
              ...input.forwardedProps,
              ...optionalProperty("editorInstructions", editorInstructions),
            };
      const events = yield* chat.run({
        params: { session: session.id },
        payload: {
          runId,
          ...input,
          ...optionalProperty("forwardedProps", forwardedProps),
        },
      });
      return { runId, events };
    },
    withEngineFetch,
    Effect.mapError(engineRequestFailure),
  );

  /**
   * Forwards the events of a run just started, after the rest of a run the editor got only part
   * of; the approvals it ends waiting for.
   */
  const forwardStartedRun = (
    session: BridgeSession,
    turn: PromptTurn,
    { runId, events }: Effect.Success<ReturnType<typeof startRun>>,
  ) =>
    beginRead(session, turn, runId).pipe(
      Effect.andThen(forwardRun(session, turn, runId, events)),
      Effect.mapError(engineRequestFailure),
    );

  /**
   * Follows a run the bridge did not start (the board asked the planner, a notification woke the
   * conversation, a left message became a turn), from where its events last reached the editor.
   * The rest of an earlier run the editor got only part of goes out first.
   */
  const joinRun = Effect.fn("AcpAgent.joinRun")(
    function* (session: BridgeSession, turn: PromptTurn, runId: string) {
      yield* beginRead(session, turn, runId);
      return yield* forwardRun(session, turn, runId, yield* eventsFromLast(session, runId));
    },
    Effect.mapError(engineRequestFailure),
    // A run the engine refuses to give again (its log is gone or unreadable) stays as the editor got
    // it, so no one asks for it again.
    (effect, session, _turn, runId) =>
      Effect.tapError(effect, ({ reason }) =>
        Effect.when(
          markRead(session, runId),
          Effect.succeed(EngineRequestReason.guards.RequestRejected(reason)),
        ),
      ),
  );

  /**
   * Forwards the rest of a run the editor got only part of (a forwarding handed the conversation over to
   * a prompt, or a stream was cut off) before anything of another run, `next`, goes out, or before
   * an approval the conversation waits for is asked. That run has ended by then: the engine runs one
   * at a time, so its rest is a short read of its log, which a handover waits for. Its failure is
   * not the reader's own, and a rest the engine cannot give is only logged.
   */
  const readRest = (
    session: BridgeSession,
    turn: PromptTurn,
    next: Option.Option<string>,
  ): Effect.Effect<void> =>
    Effect.flatMap(Ref.get(session.forwarded), (last) =>
      Option.match(
        Option.filter(last, (run) => !run.readToEnd && !Option.contains(next, run.runId)),
        {
          onNone: () => Effect.void,
          onSome: ({ runId }) =>
            Effect.flatMap(Ref.make(Option.none<ShownFailure<RunFailureCode>>()), (failure) =>
              joinRun(session, { ...turn, failure }, runId),
            ).pipe(
              Effect.asVoid,
              Effect.catch(logFailure("ACP run rest not forwarded")),
              Effect.uninterruptible,
            ),
        },
      ),
    );

  /**
   * Starts the editor's reading of a run: the rest of a run it got only part of goes out first,
   * then the run is noted as the one being read, from where its events last reached the editor.
   * A handover waits for this step, so a run is noted before any of it can be missed.
   */
  const beginRead = (session: BridgeSession, turn: PromptTurn, runId: string) =>
    Effect.uninterruptible(
      Effect.andThen(
        readRest(session, turn, Option.some(runId)),
        Ref.update(session.forwarded, (last) =>
          Option.some({ runId, after: afterIn(last, runId), readToEnd: false }),
        ),
      ),
    );

  /**
   * Asks the editor about every approval the run waits for, one at a time, and answers them with
   * the run that resumes it, until a run ends without waiting or the turn is cancelled. A turn
   * stopped while it asks leaves the run waiting: the user asked for no more of it, and the next
   * prompt asks again. A forwarding handed over to a prompt meanwhile lets go once the answers are
   * sent: the editor shows a question until it is answered, and the run would otherwise be left
   * waiting for approvals the user already answered.
   */
  const answered = (
    session: BridgeSession,
    turn: PromptTurn,
    waiting: Option.Option<PendingInterrupts>,
  ): Effect.Effect<void, EngineRequestFailed | Cause.UnknownError> =>
    Effect.flatMap(Ref.get(turn.cancelled), (cancelled) =>
      Option.match(
        Option.filter(waiting, () => !cancelled),
        {
          onNone: () => Effect.void,
          onSome: ({ runId, pending }) =>
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const resume = yield* Effect.forEach(
                  pending,
                  (interrupt) =>
                    Effect.map(
                      askEditor(turn, session, askedCall(interrupt)),
                      (approved): ResumeEntry => ({
                        interruptId: interrupt.id,
                        status: "resolved",
                        payload: { approved },
                      }),
                    ),
                  { concurrency: 1 },
                );
                if (yield* Ref.get(turn.cancelled)) return;
                const resumed = yield* startRun(session, {
                  parentRunId: runId,
                  messages: [],
                  resume,
                });
                yield* restore(
                  Effect.flatMap(forwardStartedRun(session, turn, resumed), (next) =>
                    answered(session, turn, next),
                  ),
                );
              }),
            ),
        },
      ),
    );

  /**
   * Asks the editor, inside a prompt, about the approvals a run of the conversation waits for and
   * answers them, for a prompt the engine refused with `approval_pending`: the run the engine started
   * by itself (the board asked the planner) stopped for them, and no new turn goes in before
   * they are answered. True when the prompt can send its message now; false when the engine names
   * no approval, or the prompt was stopped while it asked. The editor first gets the rest of that
   * run when a forwarding handed it over partway.
   */
  const answerWaiting = Effect.fn("AcpAgent.answerWaiting")(function* (
    session: BridgeSession,
    turn: PromptTurn,
  ) {
    yield* readRest(session, turn, Option.none());
    const { interrupts } = yield* chat
      .snapshot({ params: { session: session.id }, query: { limit: 1 } })
      .pipe(withEngineFetch, Effect.mapError(engineRequestFailure));
    if (interrupts === null) return false;
    yield* answered(session, turn, Option.some(interrupts)).pipe(
      // Another client answered them first; the message can go in all the same.
      Effect.catchIf(
        (failure) =>
          Schema.is(EngineRequestFailed)(failure) && failure.code === "approval_not_pending",
        () => Effect.void,
      ),
    );
    return !(yield* Ref.get(turn.cancelled));
  });

  /** Whether the editor got the run's events to the end. */
  const wasReadToEnd = (session: BridgeSession, runId: string) =>
    Effect.map(
      Ref.get(session.forwarded),
      Option.exists((run) => run.runId === runId && run.readToEnd),
    );

  /**
   * Stays with the conversation until the left message has been read and the run that read it
   * ended: each run the engine starts meanwhile is forwarded, and its approvals are asked in the editor.
   * The engine names the reading run on the message a moment before that run is live, so the wait
   * ends only once that run is the conversation's last one. True when a run read the message;
   * false when it was left unread (suspended after a failed or stopped run) or is no longer listed.
   */
  const followLeftMessage = (
    session: BridgeSession,
    turn: PromptTurn,
    messageId: string,
  ): Effect.Effect<boolean, Error> =>
    Effect.gen(function* () {
      const left = (yield* api.queuedMessages(session.id)).items.find(
        (item) => item.id === messageId,
      );
      const { running, lastRun } = yield* api.sessionState(session.id);
      if (running !== null) {
        yield* Effect.flatMap(joinRun(session, turn, running.runId), (waiting) =>
          answered(session, turn, waiting),
        );
        return yield* followLeftMessage(session, turn, messageId);
      }
      const reader = left?.state._tag === "delivered" ? (left.state.runId ?? null) : null;
      const pending =
        left?.state._tag === "waiting" ||
        (reader !== null && (lastRun?.runId !== reader || lastRun.status === "running"));
      if (pending) {
        yield* Effect.sleep(idleRecheckMs);
        return yield* followLeftMessage(session, turn, messageId);
      }
      // A short run can start and end between two looks; its events are read from its log.
      if (reader !== null && !(yield* wasReadToEnd(session, reader)))
        yield* joinRun(session, turn, reader);
      return left?.state._tag === "delivered";
    });

  /**
   * Takes the message a prompt left in the engine's queue back out when the prompt ends before a run
   * read it: the run it was left for failed or was stopped first. The engine then suspends the message
   * for the user to confirm instead of sending it on its own (R03), which an editor has no way to
   * do, and a suspended message keeps every later one from being delivered. The editor heard that the
   * prompt failed or was cancelled, so its message goes with it.
   */
  const withdrawUnread = (session: BridgeSession, unread: Ref.Ref<Option.Option<string>>) =>
    Effect.flatMap(
      Ref.get(unread),
      Option.match({
        onNone: () => Effect.void,
        onSome: (messageId) =>
          api.removeQueuedMessage(session.id, messageId).pipe(
            Effect.asVoid,
            Effect.catchIf(
              (failure) => Schema.is(KeptMessage)(failure.code),
              () => Effect.void,
            ),
            Effect.catch(logFailure("ACP left message not withdrawn")),
          ),
      }),
    );

  /**
   * Shows the editor the runs the engine starts while no prompt is open. The approvals such a run
   * stops for are asked here only of an editor that answers them outside a prompt
   * (`ApprovalOutsidePrompt`); for any other editor they wait in the engine, and the next prompt
   * asks them first (`answerWaiting`).
   */
  const watchRuns = (session: BridgeSession) =>
    Effect.gen(function* () {
      if (Option.isSome(yield* Ref.get(session.turn))) return;
      const { running, lastRun } = yield* session.telling.withPermit(
        Effect.tap(api.sessionState(session.id), (state) => reportGoal(session, state)),
      );
      // A run still going is followed on; one that ended between two looks, or before the editor
      // got all of it, is read from its log.
      const runId = running?.runId ?? lastRun?.runId;
      if (runId === undefined || (running === null && (yield* wasReadToEnd(session, runId))))
        return;
      const handover = yield* Deferred.make<void>();
      const turn: PromptTurn = {
        client: session.client,
        calls: yield* Ref.make(HashMap.empty<string, StreamedCall>()),
        cancelled: yield* Ref.make(false),
        failure: yield* Ref.make(Option.none<ShownFailure<RunFailureCode>>()),
        handover: Option.some(handover),
        ended: yield* Deferred.make<void>(),
      };
      if (!(yield* claimTurn(session, turn))) return;
      // The editor shows the run as a turn that no prompt answers, so it hears when the run begins
      // and when it ends, however it ends, with the error of one that failed. A prompt that takes
      // the session over ends that turn with its own answer instead.
      yield* reportWorkBegan(session);
      yield* joinRun(session, turn, runId).pipe(
        Effect.flatMap((waiting) =>
          Effect.when(answered(session, turn, waiting), Ref.get(asksOutsidePrompt)),
        ),
        Effect.raceFirst(Deferred.await(handover)),
        Effect.ensuring(
          Ref.get(turn.failure).pipe(
            Effect.flatMap((failure) => reportWorkEnded(session, failure)),
            Effect.when(Effect.map(Deferred.isDone(handover), (handedOver) => !handedOver)),
            Effect.andThen(releaseTurn(session, turn)),
          ),
        ),
      );
    }).pipe(
      // A run that could not be followed is only missing from the editor; the next look tries again.
      Effect.catch(logFailure("ACP run forwarding failed")),
      Effect.repeat({
        schedule: Schedule.spaced(bridgePollMs),
        while: () => Effect.map(sessionOf(session.id), Option.isSome),
      }),
      Effect.delay(bridgePollMs),
    );

  /**
   * Takes the session's turn, in one Ref.modify so two prompts never share it. A forwarding of a run
   * the engine started hands the session over first, once the editor has answered what the forwarding
   * asks it; another prompt's turn is not taken. The tool calls the forwarding saw start come along,
   * since the rest of its run may end them.
   */
  const claimTurn = (session: BridgeSession, turn: PromptTurn): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const holder = yield* Ref.modify(
        session.turn,
        (current): readonly [Option.Option<PromptTurn>, Option.Option<PromptTurn>] =>
          Option.isSome(current) ? [current, current] : [current, Option.some(turn)],
      );
      if (Option.isNone(holder)) return true;
      if (Option.isNone(holder.value.handover) || Option.isSome(turn.handover)) return false;
      yield* Deferred.succeed(holder.value.handover.value, undefined);
      yield* Deferred.await(holder.value.ended);
      const started = yield* Ref.get(holder.value.calls);
      yield* Ref.update(turn.calls, (calls) => HashMap.union(started, calls));
      return yield* claimTurn(session, turn);
    });

  /**
   * Takes the session's turn for a prompt sent while another prompt holds it, once that prompt has
   * ended; a forwarding of a run the engine started still hands over at once. The prompt turn it waited
   * for last, whose stop or failure the waiting prompt may carry on.
   */
  const awaitTurn = (
    session: BridgeSession,
    turn: PromptTurn,
    waited: Option.Option<PromptTurn>,
  ): Effect.Effect<Option.Option<PromptTurn>> =>
    Effect.gen(function* () {
      if (yield* claimTurn(session, turn)) return waited;
      const holder = Option.filter(yield* Ref.get(session.turn), (held) =>
        Option.isNone(held.handover),
      );
      yield* Effect.transposeOption(Option.map(holder, (held) => Deferred.await(held.ended)));
      return yield* awaitTurn(
        session,
        turn,
        Option.orElse(holder, () => waited),
      );
    });

  /** Lets the session go, so a forwarding or a waiting prompt can take it. */
  const releaseTurn = (session: BridgeSession, turn: PromptTurn) =>
    Ref.set(session.turn, Option.none()).pipe(
      Effect.andThen(Deferred.succeed(turn.ended, undefined)),
    );

  /**
   * Tells the editor how the conversation's Goal stands, when that changed since it was last
   * told. It rides on a session info update, under `_meta["context-agent"].goal`: ACP has no
   * update of its own for a goal.
   */
  const reportGoal = (session: BridgeSession, state: RunSummary) =>
    Effect.gen(function* () {
      const tell = (told: Ref.Ref<Option.Option<string>>, now: string, update: SessionUpdate) =>
        Effect.when(
          Effect.sync(
            () =>
              void session.client.notify(acp.methods.client.session.update, {
                sessionId: session.id,
                update,
              }),
          ),
          Ref.modify(told, (last) => [!Option.contains(last, now), Option.some(now)]),
        );
      const goal = goalLine(state);
      yield* tell(session.goalTold, stringifyJson(goal), {
        sessionUpdate: "session_info_update",
        _meta: { "context-agent": { goal } },
      });
      // The Plan's Goal tasks as the editor's task list; with no Goal tasks a shown list is taken away.
      const entries = planEntries(state);
      if (entries.length > 0 || Option.isSome(yield* Ref.get(session.planTold)))
        yield* tell(
          session.planTold,
          stringifyJson(entries),
          entries.length > 0
            ? {
                sessionUpdate: "plan_update",
                plan: { type: "items", planId: taskListId, entries: [...entries] },
              }
            : { sessionUpdate: "plan_removed", planId: taskListId },
        );
      // The Plan as a document while it waits for approval; approving or leaving takes it away.
      const document = planDocument(state);
      if (document !== null || Option.isSome(yield* Ref.get(session.planGoalTaskTold)))
        yield* tell(
          session.planGoalTaskTold,
          document ?? "",
          document === null
            ? { sessionUpdate: "plan_removed", planId: planGoalTaskId }
            : {
                sessionUpdate: "plan_update",
                plan: { type: "markdown", planId: planGoalTaskId, content: document },
              },
        );
    });

  /** Tells the editor the conversation's name when it has one it was not told yet. */
  const reportTitle = (session: BridgeSession) =>
    Effect.gen(function* () {
      const title = (yield* api.sessions(session.project.id)).find(
        (listed) => listed.id === session.id,
      )?.title;
      if (!isTruthy(title)) return;
      const changed = yield* Ref.modify(session.titleTold, (last) => [
        !Option.contains(last, title),
        Option.some(title),
      ]);
      if (!changed) return;
      yield* Effect.sync(
        () =>
          void session.client.notify(acp.methods.client.session.update, {
            sessionId: session.id,
            update: { sessionUpdate: "session_info_update", title },
          }),
      );
    });

  /** Tells the editor which of the conversation's agents are at work, when that changed. */
  const reportAgents = (session: BridgeSession) =>
    Effect.gen(function* () {
      const agents = (yield* api.subagentStatuses(session.id))
        .filter((agent) => agent.status === "running")
        .map((agent) => ({ id: agent.id, title: agentAtWorkTitle(agent) }));
      const now = stringifyJson(agents);
      const changed = yield* Ref.modify(session.agentsTold, (last) => [last !== now, now]);
      if (!changed) return;
      yield* Effect.sync(
        () => void session.client.notify(agentsNotification, { sessionId: session.id, agents }),
      );
    });

  /** Reads what may have changed of the conversation from the engine and tells the editor of it. */
  const tellChanges = (session: BridgeSession, changed: ReadonlyArray<Change>) =>
    session.telling.withPermit(
      Effect.all(
        [
          Effect.when(
            Effect.flatMap(api.sessionState(session.id), (state) => reportGoal(session, state)),
            Effect.succeed(Arr.contains(changed, "goal")),
          ),
          Effect.when(reportTitle(session), Effect.succeed(Arr.contains(changed, "title"))),
          Effect.when(reportAgents(session), Effect.succeed(Arr.contains(changed, "agents"))),
        ],
        { discard: true, concurrency: 1 },
      ),
    );

  /**
   * Follows the engine's change events of an open conversation, so a Goal, Plan, name or agent at work
   * changed in the engine or by its board reaches the editor when it changes, not when a prompt next
   * ends. The conversation's own stream names its Goal and Plan (`run-state`) and its agents
   * (`subagents`); its project's stream names its name (`sessions`). A burst of events is read
   * once. Both streams are opened again after a short wait when either ends, fails or falls silent,
   * until the editor's connection closes.
   */
  const followChanges = (session: BridgeSession) => {
    const following = Effect.gen(function* () {
      const own = yield* events.session({ params: { session: session.id } });
      const project = yield* events.project({ params: { project: session.project.id } });
      // Agents set to work while no stream was open, such as before the editor opened the session.
      yield* tellChanges(session, ["agents"]).pipe(
        Effect.catch(logFailure("ACP change report failed")),
      );
      yield* Stream.merge(
        own.pipe(Stream.timeout(changeSilenceMs), Stream.map(ownChanges), Stream.flattenIterable),
        project.pipe(
          Stream.timeout(changeSilenceMs),
          Stream.filter(namesChange(["sessions", "all"])),
          Stream.as("title" as const),
        ),
        { haltStrategy: "either" },
      ).pipe(
        Stream.groupedWithin(changeBatch, changeWindowMs),
        Stream.runForEach((changed) =>
          tellChanges(session, changed).pipe(Effect.catch(logFailure("ACP change report failed"))),
        ),
      );
    }).pipe(withEngineFetch, Effect.catch(logFailure("ACP change events failed")));
    return following.pipe(
      Effect.andThen(Effect.sleep(changeReconnectMs)),
      Effect.repeat({ while: () => Effect.map(sessionOf(session.id), Option.isSome) }),
      Effect.raceFirst(Deferred.await(disconnected)),
      // The editor knows the session once the request that opened it is answered.
      Effect.delay(bridgePollMs),
    );
  };

  /**
   * Tells the editor the composer's commands once the request that opened the session has been
   * answered: an editor learns the session's id from that answer.
   */
  const announceCommands = (client: AgentContext, sessionId: string) =>
    Effect.forkDetach(
      Effect.sleep("50 millis").pipe(
        Effect.andThen(
          Effect.sync(
            () =>
              void client.notify(acp.methods.client.session.update, {
                sessionId,
                update: availableCommands(),
              }),
          ),
        ),
      ),
    );

  /** Runs a composer command against the engine; a refused one says why. */
  const runCommand = Effect.fn("AcpAgent.runCommand")(function* (
    session: BridgeSession,
    turn: PromptTurn,
    command: { readonly name: CommandName; readonly argument: string },
  ) {
    const sessionId = session.id;
    const change = (goalState: GoalStateChange, done: MessageDescriptor) =>
      Effect.as(api.changeGoalState(sessionId, goalState), said(i18n._(done)));
    /** `/goal` with one of these words steers the Goal; any other text is what to achieve. */
    const goalWords = {
      "": change(
        SessionChange.cases.Move.make({ move: "goal" }),
        msg`Goal 모드로 바꿨습니다. 이루려는 것을 적어 주십시오.`,
      ),
      pause: change(
        { _tag: "Control", goalAction: "pause" },
        msg`Goal을 일시 중지했습니다. 실행 중이던 Goal 태스크는 끝까지 실행합니다.`,
      ),
      resume: change({ _tag: "Control", goalAction: "resume" }, msg`Goal을 다시 시작했습니다.`),
      clear: change({ _tag: "Control", goalAction: "stop" }, msg`Goal을 중지했습니다.`),
    } satisfies Record<string, Effect.Effect<CommandReply, EngineRequestFailed>>;
    const isGoalWord = (word: string): word is keyof typeof goalWords =>
      Object.hasOwn(goalWords, word);
    /** `/goal <what to achieve>`: a conversation already on a Goal keeps its phase. */
    const sendGoal = (message: string) =>
      Effect.gen(function* () {
        // A conversation already on a Goal keeps its phase; the model edits that Goal.
        const { goalState } = yield* api.sessionState(sessionId);
        if (goalState.phase === "chat")
          yield* api.changeGoalState(sessionId, SessionChange.cases.Move.make({ move: "goal" }));
        return CommandReply.Sent({ message });
      });
    /**
     * `/goal --stage [text]`: the Goal stops at a ready Plan for review. In chat or planning it
     * moves to the Goal with stageOnly; then the text, if any, goes to the model.
     */
    const staged = (text: string) =>
      Effect.gen(function* () {
        const { goalState } = yield* api.sessionState(sessionId);
        if (goalState.phase === "chat" || goalState.phase === "planning")
          yield* api.changeGoalState(
            sessionId,
            SessionChange.cases.Move.make({ move: "goal", stageOnly: true }),
          );
        return text === ""
          ? said(i18n._(msg`Goal 모드로 바꿨습니다. 이루려는 것을 적어 주십시오.`))
          : CommandReply.Sent({ message: text });
      });
    const commands: Readonly<
      Record<
        CommandName,
        (argument: string) => Effect.Effect<CommandReply, EngineRequestFailed | Cause.UnknownError>
      >
    > = {
      goal: (argument) =>
        isGoalWord(argument)
          ? goalWords[argument]
          : Option.match(stagedText(argument), {
              onSome: (text) => staged(text),
              onNone: () => sendGoal(argument),
            }),
      execute: () =>
        Effect.flatMap(api.board(sessionId), ({ approval }) =>
          change(
            SessionChange.cases.Move.make({ move: "run", ...(approval && { approval }) }),
            msg`Plan을 승인했습니다. 보드가 Goal 태스크를 시작합니다.`,
          ),
        ),
      chat: () =>
        change(SessionChange.cases.Move.make({ move: "chat" }), msg`Chat 모드로 돌아왔습니다.`),
      compact: () =>
        Effect.map(api.compact(sessionId), ({ tokensBefore, tokensAfter, summaryFailed }) =>
          said(
            i18n._(
              summaryFailed
                ? msg`앞선 대화를 모두 요약하지는 못했습니다. 모델이 읽는 대화: ${{ tokensBefore }} → ${{ tokensAfter }} 토큰.`
                : msg`모델이 읽는 대화를 줄였습니다: ${{ tokensBefore }} → ${{ tokensAfter }} 토큰.`,
            ),
          ),
        ),
      board: (argument) => Effect.map(answerBoardCommand({ api, sessionId, argument }), said),
      image: (argument) =>
        Effect.gen(function* () {
          const toolCallId = `image:${yield* crypto.uuidV7()}`;
          const ask = (toolCall: ToolCallUpdate, options: ReadonlyArray<PermissionOption>) =>
            Effect.map(
              nativePromise(() =>
                turn.client.request(acp.methods.client.session.requestPermission, {
                  sessionId,
                  toolCall,
                  options: [...options],
                }),
              ),
              ({ outcome }: RequestPermissionResponse) =>
                outcome.outcome === "selected" ? Option.some(outcome.optionId) : Option.none(),
            );
          const text = yield* runImageCommand(
            {
              api,
              sessionId,
              toolCallId,
              ask,
              tell: (update) => notify(turn, sessionId, update),
              // The editor's stop marks the turn; the paid request is given up with it.
              stopped: Ref.get(turn.cancelled).pipe(
                Effect.repeat({ until: Boolean, schedule: Schedule.spaced("200 millis") }),
                Effect.asVoid,
              ),
            },
            argument,
          );
          return said(text);
        }),
    };
    return yield* commands[command.name](command.argument).pipe(
      Effect.catchTag("EngineRequestFailed", ({ code }) =>
        Effect.gen(function* () {
          const refusal = i18n._(msg`요청이 거절됐습니다: ${{ code }}`);
          // An editor that compacts by itself would read a prompt that ended well as compacted.
          if (command.name === "compact" && (yield* Ref.get(showsCompaction)))
            yield* notify(turn, sessionId, {
              sessionUpdate: "compaction_update",
              compactionId: `compact:${yield* crypto.uuidV7()}`,
              status: "failed",
              error: refusal,
            });
          return said(refusal);
        }),
      ),
    );
  });

  const open = Effect.fn("AcpAgent.open")(function* (
    sessionId: string,
    project: ProjectSummary,
    client: AgentContext,
    root: string,
  ) {
    const session: BridgeSession = {
      id: sessionId,
      project,
      root,
      turn: yield* Ref.make(Option.none<PromptTurn>()),
      client,
      forwarded: yield* Ref.make(Option.none<ForwardedRun>()),
      editorInstructions: yield* Ref.make(Option.none<string>()),
      goalTold: yield* Ref.make(Option.none<string>()),
      planTold: yield* Ref.make(Option.none<string>()),
      planGoalTaskTold: yield* Ref.make(Option.none<string>()),
      titleTold: yield* Ref.make(Option.none<string>()),
      toolApprovals: yield* createConversationToolApprovals,
      agentsTold: yield* Ref.make(stringifyJson([])),
      telling: yield* Semaphore.make(1),
    };
    // What ran before the session was opened is history, which `session/load` replays itself.
    const { running, lastRun } = yield* api.sessionState(sessionId);
    if (running === null && lastRun !== null)
      yield* Ref.set(
        session.forwarded,
        Option.some({ runId: lastRun.runId, after: Option.none(), readToEnd: true }),
      );
    yield* Ref.update(sessions, HashMap.set(sessionId, session));
    yield* Effect.forkDetach(watchRuns(session));
    yield* Effect.forkDetach(followChanges(session));
    return session;
  });

  /**
   * Attaches the MCP servers the editor passed to the conversation, in place of any it had: its
   * runs, subagents and Goal tasks get their tools without the project's trust step (decided
   * 2026-12-06). An editor's entry carries a short-lived credential that is new each time it
   * opens the conversation, so every `session/new` and `session/load` sends the list again. A
   * failure is logged by its code only and leaves the conversation without the editor's tools.
   */
  const attachServers = (sessionId: string, servers: ReadonlyArray<McpServer>) =>
    Effect.flatMap(Ref.get(ownMcpServers), (own) =>
      api.setSessionMcpServers(sessionId, attachableServers(servers, own)),
    ).pipe(
      Effect.asVoid,
      Effect.catchTag("EngineRequestFailed", logFailure("ACP MCP servers not attached")),
    );

  /**
   * Gives the conversation the skills the editor turned off, when it named them. Its runs,
   * subagents and Goal tasks then leave them out. A failure is logged by its code only, and the
   * conversation keeps the list it had.
   */
  const turnOffSkills = (sessionId: string, meta: NewSessionRequest["_meta"]) =>
    Option.match(decodeDisabledSkills(meta), {
      onNone: () => Effect.void,
      onSome: (told) =>
        api
          .setDisabledSkills(sessionId, told["context-agent"].disabledSkills)
          .pipe(
            Effect.asVoid,
            Effect.catchTag("EngineRequestFailed", logFailure("ACP disabled skills not set")),
          ),
    });

  /**
   * Opens a conversation the engine just made for the editor, new or forked, and answers the request
   * that asked for it. The MCP servers the editor passes belong to this conversation alone, beside
   * the engine's own MCP settings.
   */
  const openCreatedSession = Effect.fnUntraced(function* ({
    created,
    project,
    root,
    listing,
    client,
    mcpServers,
    meta,
  }: {
    readonly created: SessionSummary;
    readonly project: ProjectSummary;
    readonly root: string;
    readonly listing: Parameters<typeof openingOptions>[0];
    readonly client: AgentContext;
    readonly mcpServers: ReadonlyArray<McpServer>;
    readonly meta: NewSessionRequest["_meta"];
  }) {
    yield* attachServers(created.id, mcpServers);
    yield* turnOffSkills(created.id, meta);
    yield* open(created.id, project, client, root);
    yield* announceCommands(client, created.id);
    return {
      sessionId: created.id,
      modes: sessionModes(created, project),
      ...(yield* openingOptions(listing, client, created.id, created.model)),
    };
  });

  /**
   * The message with the skills it names read first, as the page's `/skill` asks: t3code's
   * composer writes a picked skill as `$<name>`. Only the conversation's own skills count. When
   * the engine cannot list them, the message goes as written.
   */
  const readingNamedSkills = (sessionId: string, text: string) =>
    text.includes("$")
      ? api.sessionSkills(sessionId).pipe(
          Effect.map(({ skills }) =>
            withNamedSkillsRead({ text, skills: skills.map((skill) => skill.name) }),
          ),
          Effect.catchTag("EngineRequestFailed", (failure) =>
            Effect.as(logFailure("ACP skills not listed")(failure), text),
          ),
        )
      : Effect.succeed(text);

  /** The editor's folder as a real path, or why there is none. */
  const folderRoot = Effect.fn("AcpAgent.folderRoot")(function* (cwd: string) {
    return yield* fileSystem
      .realPath(cwd)
      .pipe(
        Effect.mapError(() =>
          EditorRequestRefused.make({ reason: EditorRefusal.cases.FolderNotFound.make({ cwd }) }),
        ),
      );
  });

  /** A client may open a folder automatically only where `context-agent <folder>` would open one. */
  const refuseUnlaunchable = Effect.fn("AcpAgent.refuseUnlaunchable")(function* (root: string) {
    const refusal = yield* launch.launchFolderRefusal({ fileSystem, root });
    if (isTruthy(refusal))
      return yield* EditorRequestRefused.make({
        reason: EditorRefusal.cases.ProjectNotRegistered.make({ root, reason: refusal }),
      });
  });

  /** The project the folder belongs to, registering it when nothing is there yet. */
  const projectFor = Effect.fn("AcpAgent.projectFor")(function* (root: string) {
    // A worktree worktree belongs to its repository's project, not a new folder.
    const known = yield* projectAtFolder(yield* api.projects, root).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
    if (Option.isSome(known)) return known.value;
    // A client that opens a folder may register it, but only where `context-agent <folder>`
    // would open one; the engine's own path checks still decide.
    yield* refuseUnlaunchable(root);
    const recovered = yield* api.addProject(root).pipe(
      Effect.catchIf(
        (failure) =>
          Schema.is(EngineRequestFailed)(failure) &&
          failure.code === "project_rejected" &&
          failure.refusalReason === "already_registered",
        () =>
          Effect.map(api.projects, (projects) =>
            projects.find((candidate) => candidate.root === root),
          ),
      ),
    );
    if (!isTruthy(recovered))
      return yield* EditorRequestRefused.make({
        reason: EditorRefusal.cases.ProjectNotRegistered.make({ root }),
      });
    return recovered;
  });

  const requestEditorApproval = (
    turn: PromptTurn,
    session: BridgeSession,
    call: AskedCall,
    options: ReadonlyArray<PermissionOption>,
  ) =>
    Effect.gen(function* () {
      const view = toolView(call.toolName);
      const detail = approvalDetail(call);
      // The conversation's own change of a file shows as a diff. The run waits for the answer, so
      // the file read now is the one the change starts from.
      const proposedFileChange = Option.match(Option.fromNullishOr(call.requester), {
        onNone: () => changeIn(session, call.toolName, call.argumentsJson),
        onSome: () => Option.none(),
      });
      const proposedFileDiff = yield* Effect.transposeOption(
        Option.map(proposedFileChange, ({ change, path }) =>
          Effect.map(fileText(path), (current) => proposedDiff({ change, path, current })),
        ),
      );
      const detailBlocks = Option.toArray(
        Option.map(
          Option.liftPredicate(detail, (text) => text !== ""),
          (text): ToolCallContent => ({ type: "content", content: { type: "text", text } }),
        ),
      );
      const contentBlocks = [
        ...(diffContent(Option.flatten(proposedFileDiff)) ?? []),
        ...detailBlocks,
      ];
      const response: RequestPermissionResponse = yield* nativePromise(() =>
        turn.client.request(acp.methods.client.session.requestPermission, {
          sessionId: session.id,
          toolCall: {
            toolCallId: call.toolCallId,
            title: approvalTitle(call, view),
            kind: view.kind,
            status: "pending",
            // The diff names the changed file by its absolute path; t3code would list the path the
            // model wrote as a second file.
            rawInput: Option.match(proposedFileChange, {
              onNone: () => toolRawInput(call.toolName, call.argumentsJson),
              onSome: () => call.argumentsJson,
            }),
            ...optionalProperty(
              "content",
              Option.getOrUndefined(
                Option.liftPredicate(contentBlocks, (blocks) => blocks.length > 0),
              ),
            ),
          },
          options: [...options],
        }),
      );
      return response.outcome;
    });

  /** Asks the editor about one call, unless the user already allowed that tool for the conversation. */
  const askEditor = Effect.fn("AcpAgent.askEditor")(
    (turn: PromptTurn, session: BridgeSession, call: AskedCall) =>
      session.toolApprovals.decide(call, (options) =>
        requestEditorApproval(turn, session, call, options),
      ),
  );

  /** Asks the editor about subagent calls waiting for approval during a Run. */
  const requestSubagentApprovals = Effect.fnUntraced(function* (
    session: BridgeSession,
    turn: PromptTurn,
  ) {
    const asked = yield* Ref.make(HashSet.empty<string>());
    return yield* Effect.gen(function* () {
      const approvals = yield* api.approvals(session.id);
      yield* Effect.forEach(
        approvals,
        (approval) =>
          askEditor(turn, session, {
            toolCallId: approval.id,
            toolName: approval.toolName,
            argumentsJson: approval.argumentsJson,
            requester: approval.requester,
          }).pipe(
            Effect.flatMap((approved) => api.answerApproval(session.id, approval.id, approved)),
            // An unanswered approval stays pending in the engine, where the page can answer it.
            Effect.catchTag(["UnknownError", "EngineRequestFailed"], () => Effect.void),
            Effect.when(
              Ref.modify(asked, (seen) => [
                !HashSet.has(seen, approval.id),
                HashSet.add(seen, approval.id),
              ]),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(
      // A failed poll is retried with backoff. When the retries run out, or on a defect, asking
      // stops for this turn; the waiting approvals stay answerable in the engine (decided 2026-10-18).
      superviseRetry({
        message: "acp_subagent_approval_requests_stopped",
        setHealth: () => Effect.void,
      }),
      Effect.repeat({
        schedule: Schedule.spaced(bridgePollMs),
        while: SupervisedStep.$is("Continued"),
      }),
      Effect.delay(bridgePollMs),
    );
  });

  /**
   * Signs the engine in to a subscription for the editor (`authenticate`): the engine starts a login
   * that adds an account, this machine's browser opens its page, and the request answers once the
   * login has ended. A login that fails or is given up here does not keep the engine waiting.
   */
  const signIn = Effect.fn("AcpBridge.signIn")(function* (methodId: string) {
    const subscription = Option.filter(decodeSubscription(methodId), () =>
      launch.isLoopbackEngine(api),
    );
    if (Option.isNone(subscription))
      return yield* Effect.fail(
        acp.RequestError.invalidParams(
          { methodId },
          i18n._(msg`그런 로그인 방법이 없습니다: ${{ methodId }}`),
        ),
      );
    const provider = subscription.value;
    const name = subscriptionNames[provider];
    const { accounts } = yield* api.subscriptionAccounts(provider);
    // The engine names the account; the user can rename it there later.
    const started = yield* api.addAccount(provider, `${name} ${accounts.length + 1}`);
    if (started.login._tag !== "pending") return yield* loginEnded(name, started.login);
    yield* openUrl(started.login.authorizationUrl);
    return yield* api.subscriptionAccounts(provider).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(loginPollMs),
        until: (view) => view.login._tag !== "pending",
      }),
      Effect.timeoutOrElse({ duration: loginWaitMs, orElse: () => Effect.succeed(started) }),
      Effect.flatMap((view) => loginEnded(name, view.login)),
      Effect.onError(() => Effect.ignore(api.cancelAccountLogin(provider))),
    );
  });

  const app = acp
    .agent({ name: "context-generactive-agent" })
    // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
    .onRequest(acp.methods.agent.initialize, (ctx) =>
      runNativeEffect(
        Ref.set(
          asksOutsidePrompt,
          Option.isSome(decodeApprovalOutsidePrompt(ctx.params.clientCapabilities?._meta)),
        ).pipe(
          Effect.andThen(
            Ref.set(
              showsCompaction,
              Predicate.isNotNullish(ctx.params.clientCapabilities?.session?.compaction),
            ),
          ),
          Effect.andThen(
            Ref.set(
              ownMcpServers,
              Option.match(decodeOwnMcpServers(ctx.params.clientCapabilities?._meta), {
                onNone: () => [],
                onSome: (meta) => meta["context-agent"].ownMcpServers,
              }),
            ),
          ),
          // The engine's release when it answers at once; an editor may start the bridge before the engine.
          Effect.andThen(api.version),
          Effect.map(({ release }) => release),
          Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed("0.0.0") }),
          Effect.orElseSucceed(() => "0.0.0"),
        ),
      ).then((version) => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
          // A fork may go through any prompt's turn, by the message id each prompt tells.
          sessionCapabilities: { fork: { _meta: { "context-agent": { forksFromTurn: true } } } },
          // A prompt sent while one runs steers its run (`session/prompt` handler).
          _meta: { "context-agent": { steersWithPrompt: true } },
        },
        agentInfo: { name: "context-generactive-agent", version },
        // A sign-in comes back to this machine's browser, so only an engine on this machine has one.
        authMethods: launch.isLoopbackEngine(api)
          ? SubscriptionAccountProvider.literals.map((provider) => ({
              id: provider,
              name: subscriptionNames[provider],
              description: i18n._(
                msg`브라우저에서 ${{ name: subscriptionNames[provider] }}에 로그인해 엔진에 계정을 더합니다.`,
              ),
            }))
          : [],
      })),
    )
    // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
    .onRequest(acp.methods.agent.authenticate, (ctx) =>
      runNativeEffect(signIn(ctx.params.methodId).pipe(Effect.as({}), Effect.catch(editorError))),
    )
    // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
    .onRequest(acp.methods.agent.session.new, (ctx) =>
      runNativeEffect(
        Effect.gen(function* () {
          const root = yield* folderRoot(ctx.params.cwd);
          // The engine comes first: every later step talks to it, and starting it is the bridge's
          // own job when nothing answers.
          yield* launch.startEngineIfNeeded({ api, root, storageFolder });
          const auth = yield* api.auth;
          if (!AuthSummary.guards["signed-in"](auth))
            return yield* Effect.fail(signInRequired(auth.provider));
          // The model pickers are listed while the conversation is made.
          const listing = yield* Effect.forkDetach(listModels);
          const project = yield* projectFor(root);
          // A model the engine cannot run fails here, before a conversation exists.
          // A thread in a worktree of the project's repository runs there, on that branch.
          const created = yield* api.createSession(project.id, {
            ...sessionSettings(ctx.params),
            ...optionalProperty("worktreePath", root === project.root ? undefined : root),
          });
          return yield* openCreatedSession({
            created,
            project,
            root,
            listing,
            client: ctx.client,
            mcpServers: ctx.params.mcpServers,
            meta: ctx.params._meta,
          });
        }).pipe(Effect.catch(editorError)),
      ),
    )
    // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
    .onRequest(acp.methods.agent.session.load, (ctx) =>
      runNativeEffect(
        Effect.gen(function* () {
          const root = yield* folderRoot(ctx.params.cwd);
          const listing = yield* Effect.forkDetach(listModels);
          const project = yield* projectFor(root);
          const messages = yield* savedMessages(ctx.params.sessionId);
          const session = yield* Effect.flatMap(
            sessionOf(ctx.params.sessionId),
            Option.match({
              onNone: () => open(ctx.params.sessionId, project, ctx.client, root),
              onSome: Effect.succeed,
            }),
          );
          // Also when this bridge already has the conversation open: the editor's credential
          // is new on every load, and the earlier one no longer works.
          yield* attachServers(session.id, ctx.params.mcpServers);
          yield* turnOffSkills(session.id, ctx.params._meta);
          // Replays the whole saved conversation, so the editor shows what the page shows.
          yield* Effect.forEach(
            messages.flatMap((message) => message.parts.flatMap(replayed(message))),
            (update) =>
              nativePromise(() =>
                ctx.client.notify(acp.methods.client.session.update, {
                  sessionId: session.id,
                  update,
                }),
              ),
            { discard: true, concurrency: 1 },
          );
          const saved = (yield* api.sessions(project.id)).find(
            (listed) => listed.id === session.id,
          );
          // Only open conversations are listed. One the editor opens again was archived with its
          // thread, and comes back with it; its picker starts on the project's mode.
          if (saved === undefined)
            yield* api
              .restoreSession(session.id)
              .pipe(
                Effect.catchTag("EngineRequestFailed", logFailure("ACP session restore failed")),
              );
          yield* announceCommands(ctx.client, session.id);
          return {
            modes: sessionModes(saved ?? { permissionMode: null }, project),
            ...(yield* openingOptions(listing, ctx.client, session.id, saved?.model)),
          };
        }).pipe(Effect.catch(editorError)),
      ),
    )
    // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
    // A fork is a new conversation with the source's messages through the chosen turn; the
    // source's Goal and Goal tasks stay with it, and memory reads the copied messages where the source
    // recorded them.
    .onRequest(acp.methods.agent.session.fork, (ctx) =>
      runNativeEffect(
        Effect.gen(function* () {
          const root = yield* folderRoot(ctx.params.cwd);
          const listing = yield* Effect.forkDetach(listModels);
          const project = yield* projectFor(root);
          const created = yield* api.forkSession(ctx.params.sessionId, {
            throughMessageId: Option.getOrUndefined(
              Option.map(
                decodeForkPoint(ctx.params._meta),
                (point) => point["context-agent"].throughMessageId,
              ),
            ),
            // The project's own folder too: the engine stores that as none.
            worktreePath: root,
          });
          return yield* openCreatedSession({
            created,
            project,
            root,
            listing,
            client: ctx.client,
            mcpServers: ctx.params.mcpServers ?? [],
            meta: ctx.params._meta,
          });
        }).pipe(Effect.catch(editorError)),
      ),
    )
    // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
    .onRequest(acp.methods.agent.session.prompt, (ctx) =>
      runNativeEffect(
        Effect.gen(function* () {
          const session = Option.getOrUndefined(yield* sessionOf(ctx.params.sessionId));
          if (!isTruthy(session))
            return yield* EditorRequestRefused.make({
              reason: EditorRefusal.cases.SessionNotOpen.make({}),
            });
          const turn: PromptTurn = {
            client: ctx.client,
            calls: yield* Ref.make(HashMap.empty<string, StreamedCall>()),
            cancelled: yield* Ref.make(false),
            failure: yield* Ref.make(Option.none<ShownFailure<RunFailureCode>>()),
            handover: Option.none(),
            ended: yield* Deferred.make<void>(),
          };
          yield* Option.match(editorInstructionsIn(ctx.params.prompt), {
            onNone: () => Effect.void,
            onSome: (instructions) =>
              Ref.set(session.editorInstructions, Option.some(instructions)),
          });
          const written = userMessageText(ctx.params.prompt);
          const command = commandOf(written);
          // A command's words are its own; a message reads the skills it names first.
          const text = Option.isSome(command)
            ? written
            : yield* readingNamedSkills(session.id, written);
          // Images go to the engine first; the message then names them as the page's uploads do.
          const images = yield* Effect.forEach(
            ctx.params.prompt.flatMap((block) => (block.type === "image" ? [block.data] : [])),
            (data) =>
              Effect.flatMap(Effect.fromResult(Base64.decode(data)), (bytes) =>
                api.uploadAttachment(new Uint8Array(bytes)),
              ),
            { concurrency: 1 },
          ).pipe(
            Effect.mapError(() =>
              acp.RequestError.invalidParams(undefined, i18n._(msg`이미지를 읽지 못했습니다.`)),
            ),
          );
          const attachmentIds = images.map(({ id }) => id);
          // A prompt sent while another prompt's run goes steers that run (t3code's prompt
          // steering): the message cuts into the run now, and this prompt carries the turn on once
          // the other one has ended. A command acts once the turn is this prompt's.
          const steering = !(yield* claimTurn(session, turn));
          const left =
            steering && Option.isNone(command)
              ? yield* api
                  .addQueuedMessage(session.id, { text, attachmentIds, delivery: "steer" })
                  .pipe(
                    Effect.asSome,
                    // Between two runs of the other prompt nothing answers; the message is sent as
                    // this prompt's own once the other one has ended.
                    Effect.catchTag("EngineRequestFailed", () => Effect.succeedNone),
                  )
              : Option.none<{ readonly id: string }>();
          // The message this prompt left in the engine's queue, until a run has read it.
          const unread = yield* Ref.make(Option.map(left, ({ id }) => id));
          /** Stays until a run read the left message; it is no longer the prompt's to take back. */
          const follow = (messageId: string) =>
            Effect.tap(followLeftMessage(session, turn, messageId), (read) =>
              Effect.when(Ref.set(unread, Option.none()), Effect.succeed(read)),
            );
          const steered = steering
            ? yield* awaitTurn(session, turn, Option.none())
            : Option.none<PromptTurn>();
          const approvalRequests = yield* Effect.forkChild(requestSubagentApprovals(session, turn));
          return yield* Effect.gen(function* () {
            // A stop of the turn this prompt carries on stops it too, and a failure of the run its
            // message went into is its own.
            const carried = Option.getOrUndefined(steered);
            if (isTruthy(carried)) {
              yield* Ref.set(turn.cancelled, yield* Ref.get(carried.cancelled));
              if (Option.isSome(left))
                yield* Ref.set(turn.failure, yield* Ref.get(carried.failure));
            }
            if (yield* Ref.get(turn.cancelled))
              return { stopReason: "cancelled" as const satisfies StopReason };
            const reply: CommandReply = yield* Option.match(command, {
              onNone: () => Effect.succeed(CommandReply.Sent({ message: text })),
              onSome: (named) => runCommand(session, turn, named),
            });
            // A command the editor stopped (`/image` waiting for its picture) ends as stopped.
            if (yield* Ref.get(turn.cancelled))
              return { stopReason: "cancelled" as const satisfies StopReason };
            if (CommandReply.$is("Said")(reply)) {
              yield* notify(turn, session.id, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: reply.text },
              });
              return { stopReason: "end_turn" as const satisfies StopReason };
            }
            const message = reply.message;
            /**
             * Sends the message as a run of this prompt. A run the engine started by itself that
             * waits for approvals keeps every new turn out (`approval_pending`): the prompt asks
             * them first, and the message goes in after.
             */
            const send = (): Effect.Effect<void, EngineRequestFailed | Cause.UnknownError> =>
              Effect.gen(function* () {
                const messageId = yield* crypto.uuidV7();
                const started = yield* startRun(session, {
                  messages: [
                    {
                      id: messageId,
                      role: "user",
                      content:
                        images.length === 0
                          ? message
                          : [
                              ...(message.length > 0
                                ? [{ type: "text" as const, content: message }]
                                : []),
                              ...images.map(({ id }) => ({
                                type: "image" as const,
                                source: { type: "url" as const, value: attachmentUrl(id) },
                              })),
                            ],
                    },
                  ],
                });
                // Told once the engine took the message: a refused start sends it again under a new id.
                yield* notify(turn, session.id, messageIdUpdate(messageId));
                const waiting = yield* forwardStartedRun(session, turn, started);
                // Approvals: the run pauses; the editor answers each, and the run continues.
                yield* answered(session, turn, waiting);
              }).pipe(
                Effect.catchIf(
                  (failure) =>
                    Schema.is(EngineRequestFailed)(failure) && failure.code === "approval_pending",
                  (refused) =>
                    Effect.flatMap(answerWaiting(session, turn), (asked) =>
                      asked ? send() : Effect.fail(refused),
                    ),
                ),
              );
            yield* Option.match(left, {
              // The steering message is the run's now: the prompt stays until it was answered.
              onSome: ({ id }) =>
                notify(turn, session.id, messageIdUpdate(id)).pipe(Effect.andThen(follow(id))),
              onNone: () =>
                send().pipe(
                  // The engine is answering something it started itself: the message is left for
                  // that run, and the prompt stays until the conversation has answered it.
                  Effect.catchIf(
                    (failure) =>
                      Schema.is(EngineRequestFailed)(failure) && failure.code === "run_in_progress",
                    () =>
                      Effect.flatMap(
                        api.addQueuedMessage(session.id, {
                          text: message,
                          attachmentIds,
                          delivery: "wake",
                        }),
                        (waiting) =>
                          Ref.set(unread, Option.some(waiting.id)).pipe(
                            Effect.andThen(notify(turn, session.id, messageIdUpdate(waiting.id))),
                            Effect.andThen(follow(waiting.id)),
                          ),
                      ),
                  ),
                ),
            }).pipe(
              // A cancelled run's stream may end any way; the turn ends as cancelled.
              Effect.catch((error) =>
                Effect.fail(error).pipe(
                  Effect.when(Effect.map(Ref.get(turn.cancelled), (cancelled) => !cancelled)),
                ),
              ),
            );
            if (yield* Ref.get(turn.cancelled))
              return { stopReason: "cancelled" as const satisfies StopReason };
            const failure = yield* Ref.get(turn.failure);
            if (Option.isSome(failure))
              return yield* EditorRequestRefused.make({
                reason: EditorRefusal.cases.RunFailed.make(failure.value),
              });
            return { stopReason: "end_turn" as const satisfies StopReason };
          }).pipe(
            // A message no run read ends with the prompt, however the prompt ends.
            Effect.ensuring(withdrawUnread(session, unread)),
            // A prompt can write, pause or finish the Goal; the editor hears before it ends.
            Effect.ensuring(
              tellChanges(session, ["goal", "title", "agents"]).pipe(
                Effect.catch(logFailure("ACP goal report failed")),
              ),
            ),
            Effect.ensuring(
              Fiber.interrupt(approvalRequests).pipe(Effect.andThen(releaseTurn(session, turn))),
            ),
          );
        }).pipe(Effect.catch(editorError)),
      ),
    )
    // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
    // The editor's model and effort pickers give the conversation a model of its own; its next run
    // uses it. A new model starts on its default effort.
    .onRequest(acp.methods.agent.session.setConfigOption, (ctx) =>
      runNativeEffect(
        Effect.gen(function* () {
          const { configId } = ctx.params;
          const unknownValue = acp.RequestError.invalidParams(
            undefined,
            `unknown value for ${configId}: ${String(ctx.params.value)}`,
          );
          // The pickers are selects: a boolean value is none of theirs.
          const value = yield* Effect.fromOption(decodeSelectValue(ctx.params.value)).pipe(
            Effect.mapError(() => unknownValue),
          );
          const session = Option.getOrUndefined(yield* sessionOf(ctx.params.sessionId));
          if (!isTruthy(session))
            return yield* EditorRequestRefused.make({
              reason: EditorRefusal.cases.SessionNotOpen.make({}),
            });
          const modelList = yield* listModels;
          const own = (yield* api.sessions(session.project.id)).find(
            (listed) => listed.id === session.id,
          )?.model;
          const picked = yield* Effect.fromOption(
            pickedModel({
              configId,
              value,
              models: modelList.models,
              current: Option.orElse(Option.fromNullishOr(own), () => modelList.selected),
            }),
          ).pipe(Effect.mapError(() => unknownValue));
          const updated = yield* api.setSessionModel(session.id, picked);
          return { configOptions: configOptionsOf(modelList, updated.model ?? picked) };
        }).pipe(Effect.catch(editorError)),
      ),
    )
    // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
    // The editor's mode picker sets the conversation's own permission mode; its next run and the
    // calls a Goal's Goal tasks ask from then on work under it.
    .onRequest(acp.methods.agent.session.setMode, (ctx) =>
      runNativeEffect(
        Effect.gen(function* () {
          const mode = yield* Effect.fromOption(decodePermissionMode(ctx.params.modeId)).pipe(
            Effect.mapError(() =>
              acp.RequestError.invalidParams(undefined, `unknown mode: ${ctx.params.modeId}`),
            ),
          );
          yield* api.setSessionPermissionMode(ctx.params.sessionId, mode);
          yield* Effect.flatMap(
            sessionOf(ctx.params.sessionId),
            Option.match({
              onNone: () => Effect.void,
              onSome: (session) => session.toolApprovals.reset,
            }),
          );
          return {};
        }).pipe(Effect.catch(editorError)),
      ),
    )
    .onNotification(acp.methods.agent.session.cancel, (ctx) =>
      runNativeEffect(
        Effect.gen(function* () {
          const session = Option.getOrUndefined(yield* sessionOf(ctx.params.sessionId));
          if (!isTruthy(session)) return;
          const turn = Option.getOrUndefined(yield* Ref.get(session.turn));
          // With no prompt open, the editor stops the agents at work (`agentsNotification`); the
          // app stops them, and pauses the Goal's board, as its own stop of the chat does.
          if (!isTruthy(turn))
            return yield* api.cancel(session.id).pipe(
              Effect.asVoid,
              Effect.catchTag("EngineRequestFailed", (failure) =>
                failure.code === "no_running_run"
                  ? Effect.void
                  : logFailure("ACP stop of the agents at work failed")(failure),
              ),
            );
          yield* Ref.set(turn.cancelled, true);
          // The engine's cancel stops the run for good; closing the stream alone would not (R10).
          yield* api.cancel(session.id).pipe(
            // The turn is already marked cancelled; a failed app cancel is only logged.
            Effect.catchTag("EngineRequestFailed", logFailure("ACP cancel request failed")),
          );
        }),
      ),
    );

  const connection = app.connect(options.stream);
  void connection.closed.finally(() =>
    runNativeEffect(
      Deferred.succeed(disconnected, undefined).pipe(
        Effect.andThen(Ref.getAndSet(sessions, HashMap.empty())),
        Effect.flatMap((opened) =>
          // The editor is about to revoke the credentials of the servers it attached, so the
          // conversations this bridge opened give them up. Best effort: the engine may be gone.
          Effect.forEach(
            HashMap.keys(opened),
            (sessionId) => Effect.ignore(api.setSessionMcpServers(sessionId, [])),
            { concurrency: "unbounded", discard: true },
          ),
        ),
      ),
    ),
  );
  return connection;
});

/** What the bridge serves an editor with. */
interface AcpAgentOptions {
  readonly stream: AcpStream;
  readonly api: EngineApi;
  /** The storage folder an engine the bridge starts opens. */
  readonly storageFolder?: string | undefined;
  /** Opens a sign-in page in this machine's browser; a test passes its own. */
  readonly openUrl?: (url: string) => Effect.Effect<void>;
}

/** The agent side of ACP for editors such as Zed, backed by the running engine (R17). */
export const startAcpAgent = (options: AcpAgentOptions) =>
  // The bridge runs in its own process, outside the engine's services.
  Layer.mergeAll(
    SecretRedactor.layer,
    FetchHttpClient.layer,
    NodeCrypto.layer,
    NodeFileSystem.layer,
  ).pipe(
    Layer.build,
    Effect.flatMap((services) => Effect.provideContext(makeAcpAgent(options), services)),
    Effect.scoped,
  );
