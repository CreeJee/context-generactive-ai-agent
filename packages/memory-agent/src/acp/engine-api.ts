import { Effect, Function as EffectFunction, Match, Result, Schema } from "effect";
import { GeneratedImage } from "../api/engine-api/image-generation.ts";
import {
  ProjectBoardCommand,
  ProjectBoardSettings,
  ProjectMemoryBatchCommand,
  ProjectMemoryBatchesView,
  ProjectSettings,
} from "../api/engine-api/projects.ts";
import {
  CompatibleEndpointModelList,
  CompatibleEndpointTestResult,
} from "../api/engine-api/providers.ts";
import {
  DecisionAnswerInput,
  DisabledSkills,
  EditorMcpServersKept,
  EditorMcpServersRequest,
  GoalDependencies,
  GoalRetargeted,
  RunningBoardCommand,
  GoalOrchestrationRestarted,
  QuestionAnswerRequest,
  SessionChange,
  SessionQuestionsView,
  SessionWikiView,
  SubagentTranscript,
  VerificationRetryRequested,
  WikiCommand,
  WikiCommandResult,
} from "../api/engine-api/sessions.ts";
import { GoalMergeBriefingView } from "../goal-board/goal-merge-briefing.ts";
import { QuestionAnswer } from "../questions/contracts.ts";
import {
  EngineVersion,
  ConversationSettings,
  ConversationSettingsChange,
  EmbeddingCommand,
  ImageSettings,
  ImageSettingsCommand,
  ConversationImportCommand,
  ImprovementStatus,
  InterpretationOverview,
  KagiCommand,
  BoardSettings,
  BoardSettingsCommand,
  MemorySearchSettings,
  ScanCommand,
  RoleModelSettings,
} from "../api/engine-api/settings.ts";
import { ConversationImportOverview } from "../conversation-imports/contracts.ts";
import { ScanState } from "../improvements/contracts.ts";
import { KagiStatus } from "../kagi/contracts.ts";
import {
  QueuedMessageEditRequest,
  type UserMessageDelivery,
} from "../queued-messages/queue-state.ts";
import {
  GoalTaskFolderView,
  DeveloperDecisionRequest,
  RunningBoardGoalTaskView,
  BoardMode,
  GoalMergeSettingsView,
  BoardStarted,
} from "../goal-board/contracts.ts";
import { VerdictFailure } from "../goal-board/goal-task-failure-reasons.ts";
import type { EditorMcpServer } from "../mcp/contracts.ts";
import {
  type DownloadPurpose,
  EmbeddingOverview,
  ModelDownload,
} from "../memory/embedding/contracts.ts";
import { SubscriptionAccountsView, SubscriptionQuotaReport } from "../oauth/contracts.ts";
import { optionalProperty } from "../optional-property.ts";
import { ListedProject, PermissionMode, Project } from "../projects/contracts.ts";
import {
  type ModelRole,
  type ModelSelection,
  ProviderId,
  type SubscriptionAccountProvider,
} from "../providers/contracts.ts";
import {
  CompatibleEndpointModel,
  type CompatibleEndpointModelInput,
} from "../providers/compatible-endpoint-settings.ts";
import type { CrossProviderImageConsentMode } from "../settings/contracts.ts";
import { CrossProviderImageRunApproval } from "../providers/image-generation-contracts.ts";
import { SupervisedRetryHealth } from "../runtime/supervised-retry.ts";
import { SubagentMessageSent, SubagentStatusView } from "../subagents/subagent-state.ts";
import { GoalTaskCounts, GoalTaskRisk, GoalTaskStatus } from "../goals/goal-task.ts";
import {
  GoalApproval,
  BoardEdit as BoardEditSchema,
  type BoardEdit,
  BoardIntent as BoardIntentSchema,
  type BoardIntent,
  PlanStatus,
} from "../goals/contracts.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/** Where the running engine is, unless `CONTEXT_AGENT_URL` says otherwise. */
export const defaultEngineUrl = "http://127.0.0.1:5173";

const ProjectSummary = Schema.Struct({
  id: Schema.String,
  root: Schema.String,
  name: Schema.String,
  permissionMode: PermissionMode,
});
const ModelSelectionSummary = Schema.Struct({
  provider: Schema.String,
  account: Schema.optional(Schema.String),
  model: Schema.String,
  reasoningEffort: Schema.String,
});
const CompatibleEndpointSummary = Schema.Struct({
  accounts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      selected: Schema.optional(Schema.Boolean),
      baseUrl: Schema.optional(Schema.String),
      hasApiKey: Schema.optional(Schema.Boolean),
      models: Schema.optional(Schema.Array(CompatibleEndpointModel)),
    }),
  ),
});
const SelectDefaultModelBody = Schema.Struct({
  provider: ProviderId,
  reasoningEffort: Schema.String,
});
const SessionSummary = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  /** The conversation's own permission mode; null follows its project's. */
  permissionMode: Schema.NullOr(PermissionMode),
  /** Its name: the one it was given, else the start of its first message; null before either. */
  title: Schema.optional(Schema.NullOr(Schema.String)),
  /** The model it runs on; null follows the engine's selected model. */
  model: Schema.optional(Schema.NullOr(ModelSelectionSummary)),
});
/**
 * A provider's models as `/api/models` lists them, and the engine's selection when that provider is
 * the one the engine runs on (null otherwise).
 */
const ModelList = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      id: Schema.String,
      displayName: Schema.String,
      defaultReasoningEffort: Schema.String,
      supportedReasoningEfforts: Schema.Array(Schema.String),
    }),
  ),
  selected: Schema.NullOr(ModelSelectionSummary),
});
/**
 * The engine's current provider and the case of its connection: the bridge needs whether it is
 * signed in, and which provider to name when it is not. Asked without a provider, `/api/auth`
 * answers for the provider the engine's runs use.
 */
export const AuthSummary = JsonTaggedUnion({
  "signed-out": { provider: ProviderId },
  pending: { provider: ProviderId },
  "signed-in": { provider: ProviderId },
  error: { provider: ProviderId },
});
/** The subagent a waiting approval is for; one started for a single task has no name. */
const ApprovalRequester = Schema.Struct({ name: Schema.NullOr(Schema.String) });
export type ApprovalRequester = typeof ApprovalRequester.Type;

const RunSummary = Schema.Struct({
  running: Schema.NullOr(Schema.Struct({ runId: Schema.String })),
  /** The newest run and whether it still goes: `running` from the moment the engine records it. */
  lastRun: Schema.NullOr(Schema.Struct({ runId: Schema.String, status: Schema.String })),
  /** `chat` for a plain conversation; any other phase is a Goal in some state. */
  goalState: Schema.Struct({
    phase: Schema.String,
    goal: Schema.NullOr(Schema.Struct({ statement: Schema.String, status: Schema.String })),
    /** A ready Plan waits for review even when the permission mode approves it; absent is false. */
    stageOnly: Schema.optional(Schema.Boolean),
    /** The Plan's Goal tasks in their order, each with the board column it stands in. */
    plan: Schema.NullOr(
      Schema.Struct({
        /** `draft` and `ready` wait for approval; `executing` runs on the board. */
        status: Schema.String,
        summary: Schema.String,
        goalTasks: Schema.Array(
          Schema.Struct({
            title: Schema.String,
            description: Schema.String,
            acceptanceCriteria: Schema.Array(Schema.String),
            status: Schema.String,
          }),
        ),
        risks: Schema.Array(Schema.String),
        openQuestions: Schema.Array(Schema.String),
      }),
    ),
  }),
  /** What the Goal's run is doing; `blocked` waits for a person. */
  execution: Schema.optional(
    Schema.Struct({ _tag: Schema.String }).pipe(Schema.encodeKeys({ _tag: "type" })),
  ),
});
export type RunSummary = typeof RunSummary.Type;
const QueuedMessagesSummary = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      /** `waiting` until a run reads it; `delivered` names that run once the engine has claimed it. */
      state: Schema.Struct({
        _tag: Schema.String,
        runId: Schema.optional(Schema.NullOr(Schema.String)),
      }).pipe(Schema.encodeKeys({ _tag: "type" })),
    }),
  ),
});
const CompactSummary = Schema.Struct({
  tokensBefore: Schema.Finite,
  tokensAfter: Schema.Finite,
  summaryFailed: Schema.Boolean,
});
/**
 * The conversation's Plan as a board: its Goal tasks in Plan order, each with its column, its contract
 * and whether a hold or a pending approval keeps it from running. Null `plan` before the Goal has
 * one.
 */
const BoardSummary = Schema.Struct({
  approval: Schema.optionalKey(GoalApproval),
  plan: Schema.NullOr(
    Schema.Struct({ version: Schema.Int, status: PlanStatus, summary: Schema.String }),
  ),
  goalTasks: Schema.Array(
    Schema.Struct({
      goalTask: Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        description: Schema.String,
        status: GoalTaskStatus,
        dependsOn: Schema.Array(Schema.String),
        acceptanceCriteria: Schema.Array(Schema.String),
        boundaries: Schema.optionalKey(Schema.Array(Schema.String)),
        risk: Schema.optionalKey(GoalTaskRisk),
        requiredEvidence: Schema.optionalKey(Schema.Array(Schema.String)),
        developerDecision: Schema.optionalKey(Schema.String),
        suspended: Schema.optionalKey(Schema.Struct({ at: Schema.String })),
        approval: Schema.optionalKey(Schema.Struct({ at: Schema.String })),
      }),
    }),
  ),
});
export type BoardSummary = typeof BoardSummary.Type;
/**
 * One conversation's Plan among its project's boards, without its Goal tasks: the Goal tasks in each column
 * and those waiting for approval. A Plan that ended is not listed.
 */
const ProjectBoardSummary = Schema.Struct({
  sessionId: Schema.String,
  sessionTitle: Schema.NullOr(Schema.String),
  plan: Schema.Struct({ version: Schema.Int, status: PlanStatus, summary: Schema.String }),
  counts: GoalTaskCounts,
  boardRunning: Schema.Boolean,
  /** The conversation's place among the project's Goals, from 0: the order boards take turns in. */
  position: Schema.Finite,
  awaitingApproval: Schema.Array(
    Schema.Struct({ goalTaskId: Schema.String, title: Schema.String }),
  ),
});
export type ProjectBoardSummary = typeof ProjectBoardSummary.Type;
/**
 * Whether the conversation's Goal runs as a Goal board, whose orchestration assigns the Goal tasks, and while
 * it does, how its orchestration stands, which verifications ended without a result and how the project
 * schedules the Goal.
 */
const RunningBoardSummary = Schema.Union([
  Schema.Struct({ active: Schema.Literal(false) }),
  Schema.Struct({
    active: Schema.Literal(true),
    goalInstanceId: Schema.String,
    mode: BoardMode,
    orchestration: SupervisedRetryHealth,
    plannerStalled: Schema.Boolean,
    goalPaused: Schema.Boolean,
    allGoalTasksSuspended: Schema.Boolean,
    unverifiedGoalTasks: Schema.Array(Schema.Struct({ goalTaskId: Schema.String })).pipe(
      Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
    ),
    unverifiedExpectedResults: Schema.Array(Schema.Struct({ expectedResultId: Schema.String })),
    unverifiedGoal: Schema.NullOr(
      Schema.Struct({ failure: VerdictFailure, needsUser: Schema.Boolean }),
    ),
    mergeSettings: Schema.NullOr(GoalMergeSettingsView),
    goalTasks: Schema.Array(RunningBoardGoalTaskView),
  }),
]);
export type RunningBoardSummary = typeof RunningBoardSummary.Type;
/** A board change saved (`Applied`), or stored as a request for an executing Goal task (`Requested`). */
const BoardChangeAnswer = Schema.Struct({ _tag: Schema.Literals(["Applied", "Requested"]) }).pipe(
  Schema.encodeKeys({ _tag: "type" }),
);
/** A change of a conversation's mode (`Move`) or of its Goal's run (`Control`). */
export type GoalStateChange =
  | {
      readonly _tag: "Move";
      readonly move: "chat" | "goal" | "run";
      /** With `goal`: stop at a ready Plan for review; absent keeps the current value. */
      readonly stageOnly?: boolean;
    }
  | { readonly _tag: "Control"; readonly goalAction: "pause" | "resume" | "stop" };
const ErrorBody = Schema.Struct({
  error: Schema.String,
  /** A refusal's own reason, when the engine sends one (`project_rejected` names why). */
  reason: Schema.optional(Schema.String),
  /** The run approval an `image_approval_required` refusal gives back to be approved. */
  approval: Schema.optional(CrossProviderImageRunApproval),
});
/** A model choice the bridge passes through; the engine validates it against its own model list. */
export const ModelSelectionInput = Schema.Union([ModelSelectionSummary, Schema.Null]);

export type ProjectSummary = typeof ProjectSummary.Type;
export type SessionSummary = typeof SessionSummary.Type;
export type SessionModelInput = typeof ModelSelectionInput.Type;
/** A model a conversation runs on: its provider, endpoint account, model and effort. */
export type SessionModel = typeof ModelSelectionSummary.Type;
export type ModelList = typeof ModelList.Type;

/** The engine answered with an error, or could not be reached (`unreachable`). */
export const EngineRequestReason = Schema.TaggedUnion({
  TransportFailed: {},
  RequestRejected: {},
  InvalidResponse: {},
});

export class EngineRequestFailed extends Schema.TaggedError<
  EngineRequestFailed,
  { readonly brand: unique symbol }
>()("EngineRequestFailed", {
  status: Schema.Finite,
  code: Schema.String,
  message: Schema.String,
  reason: EngineRequestReason,
  /** The refusal's own reason from the engine's error body, when it named one. */
  refusalReason: Schema.optional(Schema.String),
  /** The run approval an `image_approval_required` refusal gives back to be approved. */
  approval: Schema.optional(CrossProviderImageRunApproval),
}) {}

/** The engine refused a request with `code`, or could not be reached (`unreachable`, status 0). */
export const requestFailure = ({
  status,
  code,
  reason,
  refusalReason,
  approval,
}: {
  readonly status: number;
  readonly code: string;
  readonly reason: keyof typeof EngineRequestReason.cases;
  readonly refusalReason?: string | undefined;
  readonly approval?: CrossProviderImageRunApproval | undefined;
}) =>
  EngineRequestFailed.make({
    status,
    code,
    message: `${code} (${status})`,
    reason: EngineRequestReason.cases[reason].make({}),
    ...optionalProperty("refusalReason", refusalReason),
    ...optionalProperty("approval", approval),
  });

/**
 * The engine's HTTP API as the ACP bridge uses it. The bridge owns no storage: the engine process
 * keeps the database, the vector index and the providers' connections, so sessions started from an
 * editor are the same sessions the web page shows.
 */
export const createEngineApi: {
  (baseUrl: string): ReturnType<typeof createEngineApiBody>;
  (baseUrl: string, fetcher: typeof fetch): ReturnType<typeof createEngineApiBody>;
  (fetcher: typeof fetch): (baseUrl: string) => ReturnType<typeof createEngineApiBody>;
} = EffectFunction.dual((args) => Schema.is(Schema.String)(args[0]), createEngineApiBody);
function createEngineApiBody(baseUrl: string, fetcher: typeof fetch = fetch) {
  const request = <A, I>(schema: Schema.Codec<A, I>, path: string, init: RequestInit = {}) =>
    Effect.gen(function* () {
      const ownerSignal = yield* Effect.abortSignal;
      const signal =
        init.signal == null ? ownerSignal : AbortSignal.any([init.signal, ownerSignal]);
      const response = yield* Effect.tryPromise({
        try: () => fetcher(`${baseUrl}${path}`, { ...init, signal }),
        catch: () => requestFailure({ status: 0, code: "unreachable", reason: "TransportFailed" }),
      });
      const parsed = yield* Effect.tryPromise({
        try: () => response.json(),
        catch: () =>
          requestFailure({
            status: response.status,
            code: "unexpected_response",
            reason: "InvalidResponse",
          }),
      }).pipe(Effect.result);
      if (!response.ok) {
        const body = Result.isSuccess(parsed) ? parsed.success : null;
        const decoded = Schema.decodeUnknownResult(ErrorBody)(body);
        const code = Result.isSuccess(decoded) ? decoded.success.error : "request_failed";
        const refusalReason = Result.isSuccess(decoded) ? decoded.success.reason : undefined;
        const approval = Result.isSuccess(decoded) ? decoded.success.approval : undefined;
        return yield* requestFailure({
          status: response.status,
          code,
          reason: "RequestRejected",
          refusalReason,
          approval,
        });
      }
      return yield* Effect.fromResult(parsed).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.mapError(() =>
          requestFailure({
            status: response.status,
            code: "unexpected_response",
            reason: "InvalidResponse",
          }),
        ),
      );
    }).pipe(Effect.scoped);

  const post = (json: string): RequestInit => ({
    method: "POST",
    headers: new Headers({ "Content-Type": "application/json" }),
    body: json,
  });
  /** Posts `value` as the engine API's endpoint decodes `body`, and reads the answer as `response`. */
  const send = <B, J, A, I>(
    body: Schema.Codec<B, J>,
    value: B,
    response: Schema.Codec<A, I>,
    path: string,
  ) =>
    Schema.encodeEffect(Schema.fromJsonString(body))(value).pipe(
      Effect.orDie,
      Effect.flatMap((json) => request(response, path, post(json))),
    );

  const selectCompatibleEndpoint = (accountId: string) =>
    request(
      CompatibleEndpointSummary,
      "/api/accounts",
      post(JSON.stringify({ provider: "openai-compatible", intent: "select", accountId })),
    );

  return {
    baseUrl,
    fetcher,
    request,

    auth: request(AuthSummary, "/api/auth"),

    projects: request(Schema.Array(ProjectSummary), "/api/projects"),

    /** Registered projects with missing-folder status; `hidden` returns archived ones instead. */
    listedProjects: (options?: { readonly hidden?: boolean }) =>
      request(
        Schema.Array(ListedProject),
        options?.hidden === true ? "/api/projects?hidden=1" : "/api/projects",
      ),

    /** Updates one project's settings; omitted fields stay as they are. */
    updateProject: (projectId: string, settings: ProjectSettings) =>
      send(ProjectSettings, settings, Project, `/api/projects/${encodeURIComponent(projectId)}`),

    /** A project's protected branches and Goal Execution Order. */
    projectBoardSettings: (projectId: string) =>
      request(
        ProjectBoardSettings,
        `/api/projects/${encodeURIComponent(projectId)}/board-settings`,
      ),

    /** A project's knowledge base batch job coverage and running states. */
    projectMemoryBatches: (projectId: string) =>
      request(
        ProjectMemoryBatchesView,
        `/api/projects/${encodeURIComponent(projectId)}/memory-batches`,
      ),

    /** Starts or stops a project's provenance tracking or wiki proposal job. */
    projectMemoryBatchAction: (projectId: string, command: ProjectMemoryBatchCommand) =>
      send(
        ProjectMemoryBatchCommand,
        command,
        ProjectMemoryBatchesView,
        `/api/projects/${encodeURIComponent(projectId)}/memory-batches`,
      ),

    /** Replaces the branches the project's Goals never auto-merge into. */
    setProtectedBranches: (projectId: string, protectedBranches: ReadonlyArray<string>) =>
      send(
        ProjectBoardCommand,
        ProjectBoardCommand.cases.SetProtectedBranches.make({
          protectedBranches: [...protectedBranches],
        }),
        ProjectBoardSettings,
        `/api/projects/${encodeURIComponent(projectId)}/board-settings`,
      ),

    /**
     * A provider's models and, when the engine runs on that provider, its selected one. A compatible
     * `account` lists that endpoint's models. Refused while the provider is signed out.
     */
    models: (target: { readonly provider: string; readonly account?: string | undefined }) =>
      request(
        ModelList,
        `/api/models?provider=${encodeURIComponent(target.provider)}${
          target.account === undefined ? "" : `&account=${encodeURIComponent(target.account)}`
        }`,
      ),

    /** The engine's release, as its build named it. */
    version: request(EngineVersion, "/api/version"),

    /** A subscription's accounts and where the login that adds one stands. */
    subscriptionAccounts: (provider: SubscriptionAccountProvider) =>
      request(SubscriptionAccountsView, `/api/accounts?provider=${provider}`),

    /** Makes `accountId` the subscription provider's selected account without touching role slots. */
    selectAccount: (provider: SubscriptionAccountProvider, accountId: string) =>
      request(
        SubscriptionAccountsView,
        "/api/accounts",
        post(JSON.stringify({ provider, intent: "select", accountId })),
      ),

    /** Makes `accountId` the selected OpenAI-compatible endpoint. */
    selectCompatibleEndpoint: selectCompatibleEndpoint,

    /**
     * Checks and saves the engine's global selected model; compatible selections switch to the named
     * endpoint first because `/api/models/:model` selects on the active endpoint.
     */
    selectDefaultModel: Effect.fnUntraced(function* (selection: ModelSelection) {
      if (selection.provider === "openai-compatible") {
        yield* selectCompatibleEndpoint(selection.account);
      }
      return yield* send(
        SelectDefaultModelBody,
        { provider: selection.provider, reasoningEffort: selection.reasoningEffort },
        ModelSelectionSummary,
        `/api/models/${encodeURIComponent(selection.model)}`,
      );
    }),

    /**
     * Saves one role's model (`planner`, `goalTaskAgent`, `verifier`, `skillSelection`, `improvement`) via its
     * `/api/settings/*` endpoint. Null turns `skillSelection` off and returns others to the default model.
     */
    setRoleModel: (role: ModelRole, selection: ModelSelection | null) =>
      Match.value(role).pipe(
        Match.when("skillSelection", () =>
          request(
            RoleModelSettings,
            "/api/settings/skill-selection",
            post(JSON.stringify({ model: selection })),
          ).pipe(Effect.map(({ model }) => model)),
        ),
        Match.when("improvement", () =>
          request(
            RoleModelSettings,
            "/api/settings/improvement-model",
            post(JSON.stringify({ model: selection })),
          ).pipe(Effect.map(({ model }) => model)),
        ),
        Match.whenOr("planner", "goalTaskAgent", "verifier", (boardRole) =>
          send(
            BoardSettingsCommand,
            BoardSettingsCommand.cases.SetRoleModel.make({ role: boardRole, selection }),
            BoardSettings,
            "/api/settings/goal-board",
          ).pipe(Effect.map(({ roleModels }) => roleModels[boardRole])),
        ),
        Match.exhaustive,
      ),

    /** Each account's quota as its provider reports it, or why it is unknown. */
    accountQuota: (provider: SubscriptionAccountProvider) =>
      request(SubscriptionQuotaReport, `/api/accounts/quota?provider=${provider}`),

    /** The board settings, with the planner's, Goal task agent's and verifier's own models. */
    boardSettings: request(BoardSettings, "/api/settings/goal-board"),

    /** Changes Goal task concurrency, project order, or a role model. */
    setBoardSettings: (command: BoardSettingsCommand) =>
      send(BoardSettingsCommand, command, BoardSettings, "/api/settings/goal-board"),

    /** How long conversations are made to fit the model. */
    conversationSettings: request(ConversationSettings, "/api/settings/conversation"),

    /** Sets the context strategy, or the share (0-50%) where it starts summarizing. */
    setConversationSettings: (change: ConversationSettingsChange) =>
      send(ConversationSettingsChange, change, ConversationSettings, "/api/settings/conversation"),

    /** Which memory a run may reach beyond its own project. */
    memorySearchSettings: request(MemorySearchSettings, "/api/settings/memory-search"),

    /** Updates cross-project memory search when supplied. */
    setMemorySearchSettings: (patch: { readonly crossProjectMemorySearch?: boolean | undefined }) =>
      request(MemorySearchSettings, "/api/settings/memory-search", post(JSON.stringify(patch))),

    /** How the embedding model runs now, next start, WebGPU status, and maintenance state. */
    embeddingSettings: request(EmbeddingOverview, "/api/settings/embedding"),

    /** Chooses the embedding mode (`auto`, `cpu`, `gpu`) or rechecks WebGPU. */
    embeddingAction: (command: EmbeddingCommand) =>
      send(EmbeddingCommand, command, EmbeddingOverview, "/api/settings/embedding"),

    /** Local models currently downloading or failed to download. */
    modelDownloads: request(Schema.Array(ModelDownload), "/api/settings/model-downloads"),

    /** Retries a failed local model download in the background. */
    retryModelDownload: (purpose: DownloadPurpose) =>
      request(
        Schema.Array(ModelDownload),
        "/api/settings/model-downloads/retry",
        post(JSON.stringify({ purpose })),
      ),

    /** How many user statements memory interpretation left failed. */
    interpretationSettings: request(InterpretationOverview, "/api/settings/interpretation"),

    /** Puts failed statements back into the memory interpretation queue. */
    retryInterpretation: request(
      InterpretationOverview,
      "/api/settings/interpretation/retry",
      post("{}"),
    ),

    /** Transcript import overview, sources, unplaced folders, failures, and health. */
    conversationImports: request(ConversationImportOverview, "/api/settings/conversation-imports"),

    /** Starts, enables, disables, restarts watching, or toggles interpretation for transcript imports. */
    editConversationImports: (command: ConversationImportCommand) =>
      send(
        ConversationImportCommand,
        command,
        ConversationImportOverview,
        "/api/settings/conversation-imports",
      ),

    /** Whether a Kagi key is registered and Kagi is enabled; never returns the key. */
    kagiSettings: request(KagiStatus, "/api/settings/kagi"),

    /** Runs a Kagi settings command (register, remove, enable, disable). */
    kagiAction: (command: KagiCommand) =>
      send(KagiCommand, command, KagiStatus, "/api/settings/kagi"),

    /** Image generation and cross-provider media consent settings. */
    imageSettings: request(ImageSettings, "/api/settings/image"),

    /** Updates image generation or cross-provider media consent settings. */
    imageAction: (command: ImageSettingsCommand) =>
      send(ImageSettingsCommand, command, ImageSettings, "/api/settings/image"),

    /** Where the improvement scan stands and its last recorded report. */
    improvements: request(ImprovementStatus, "/api/settings/improvements"),

    /** Starts or stops the background improvement scan. */
    improvementScan: (command: ScanCommand) =>
      send(ScanCommand, command, Schema.Struct({ state: ScanState }), "/api/settings/improvements"),

    /** The skill selection model; null turns skill selection off. */
    skillSelectionSettings: request(RoleModelSettings, "/api/settings/skill-selection"),

    /** The improvement scan's own model; null runs it on the selected model. */
    improvementModelSettings: request(RoleModelSettings, "/api/settings/improvement-model"),

    /**
     * The engine's selected model when it runs on `provider`, else null. Refused while the provider
     * is signed out, as its model list is.
     */
    selectedModel: (provider: SubscriptionAccountProvider) =>
      request(ModelList, `/api/models?provider=${provider}`).pipe(
        Effect.map(({ selected }) => selected),
      ),

    /**
     * Starts a browser login that adds an account named `label`; while it waits, the answer's
     * `login` carries the page to open. Refused while another login of the provider runs.
     */
    addAccount: (provider: SubscriptionAccountProvider, label: string) =>
      request(
        SubscriptionAccountsView,
        "/api/accounts",
        post(JSON.stringify({ provider, intent: "add", label })),
      ),

    /** Ends the provider's login, so the engine stops waiting for its browser. */
    cancelAccountLogin: (provider: SubscriptionAccountProvider) =>
      request(
        SubscriptionAccountsView,
        "/api/accounts",
        post(JSON.stringify({ provider, intent: "cancel" })),
      ),

    /** The OpenAI-compatible endpoints the engine has registered. */
    compatibleEndpoints: request(
      CompatibleEndpointSummary,
      "/api/accounts?provider=openai-compatible",
    ),

    /** Renames a subscription account or compatible endpoint account. */
    renameAccount: (provider: ProviderId, accountId: string, label: string) =>
      provider === "openai-compatible"
        ? request(
            CompatibleEndpointSummary,
            "/api/accounts",
            post(JSON.stringify({ provider, intent: "rename", accountId, label })),
          )
        : request(
            SubscriptionAccountsView,
            "/api/accounts",
            post(JSON.stringify({ provider, intent: "rename", accountId, label })),
          ),

    /** Registers a compatible endpoint without an API key (keys stay out of MCP). */
    createCompatibleEndpoint: (input: {
      readonly baseUrl: string;
      readonly label?: string | undefined;
    }) =>
      request(
        CompatibleEndpointSummary,
        "/api/accounts",
        post(
          JSON.stringify({
            provider: "openai-compatible",
            intent: "create",
            baseUrl: input.baseUrl,
            ...optionalProperty("label", input.label),
          }),
        ),
      ),

    /** Updates a compatible endpoint's URL while leaving any stored keychain key untouched. */
    connectCompatibleEndpoint: (accountId: string, baseUrl: string) =>
      request(
        CompatibleEndpointSummary,
        "/api/accounts",
        post(
          JSON.stringify({ provider: "openai-compatible", intent: "connect", accountId, baseUrl }),
        ),
      ),

    /** Removes a compatible endpoint. */
    removeCompatibleEndpoint: (accountId: string) =>
      request(
        CompatibleEndpointSummary,
        "/api/accounts",
        post(JSON.stringify({ provider: "openai-compatible", intent: "remove", accountId })),
      ),

    /** Reads the model list published by a compatible endpoint. */
    discoverCompatibleEndpointModels: (accountId: string) =>
      request(
        CompatibleEndpointModelList,
        "/api/accounts",
        post(JSON.stringify({ provider: "openai-compatible", intent: "discover", accountId })),
      ),

    /** Registers or updates a model on a compatible endpoint. */
    saveCompatibleEndpointModel: (accountId: string, model: CompatibleEndpointModelInput) =>
      request(
        CompatibleEndpointSummary,
        "/api/accounts",
        post(
          JSON.stringify({ provider: "openai-compatible", intent: "save-model", accountId, model }),
        ),
      ),

    /** Removes a registered model from a compatible endpoint. */
    removeCompatibleEndpointModel: (accountId: string, modelId: string) =>
      request(
        CompatibleEndpointSummary,
        "/api/accounts",
        post(
          JSON.stringify({
            provider: "openai-compatible",
            intent: "remove-model",
            accountId,
            modelId,
          }),
        ),
      ),

    /** Sends one small test request to a model on a compatible endpoint. */
    testCompatibleEndpointModel: (accountId: string, modelId: string) =>
      request(
        CompatibleEndpointTestResult,
        "/api/accounts",
        post(JSON.stringify({ provider: "openai-compatible", intent: "test", accountId, modelId })),
      ),

    /**
     * Registers a folder as a project (decided 2026-12-02: a client that opens a folder may
     * register it). The engine's own path checks still apply; the refusal's reason travels on
     * `refusalReason`.
     */
    addProject: (root: string) =>
      request(ProjectSummary, "/api/projects", post(JSON.stringify({ root }))),

    /**
     * Starts a conversation. An omitted title lets the engine name it from the first message, an
     * omitted model starts it on the engine's selected one, an omitted mode follows the project's.
     * The engine refuses a model it cannot run before it creates anything.
     */
    createSession: (
      projectId: string,
      settings: {
        readonly title?: string | undefined;
        readonly model?: SessionModelInput | undefined;
        readonly permissionMode?: PermissionMode | undefined;
        /** Another worktree of the project's repository to run in; the engine checks that it is one. */
        readonly worktreePath?: string | undefined;
      },
    ) =>
      request(
        SessionSummary,
        "/api/sessions",
        post(
          JSON.stringify({
            projectId,
            title: settings.title,
            model: settings.model ?? undefined,
            permissionMode: settings.permissionMode,
            worktreePath: settings.worktreePath,
          }),
        ),
      ),

    /**
     * A new conversation with the messages of `sessionId` through `throughMessageId` (all of them
     * when it is left out), running in `worktreePath`; the engine checks the folder as it does for a
     * new conversation.
     */
    forkSession: (
      sessionId: string,
      fork: { readonly throughMessageId?: string | undefined; readonly worktreePath: string },
    ) =>
      request(
        SessionSummary,
        `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
        post(
          JSON.stringify({
            throughMessageId: fork.throughMessageId,
            worktreePath: fork.worktreePath,
          }),
        ),
      ),

    /** The project's open conversations, newest first. */
    sessions: (projectId: string) =>
      request(
        Schema.Array(SessionSummary),
        `/api/sessions?project=${encodeURIComponent(projectId)}`,
      ),

    /** Gives the conversation a permission mode of its own, or with null follows its project's. */
    setSessionPermissionMode: (sessionId: string, mode: PermissionMode | null) =>
      request(
        SessionSummary,
        `/api/sessions/${encodeURIComponent(sessionId)}/permission-mode`,
        post(JSON.stringify({ mode })),
      ),

    /**
     * Replaces the MCP servers the editor attached to the conversation; an empty list clears
     * them. The engine keeps them in memory and answers their names and transports only.
     */
    setSessionMcpServers: (sessionId: string, servers: ReadonlyArray<EditorMcpServer>) =>
      send(
        EditorMcpServersRequest,
        { servers },
        EditorMcpServersKept,
        `/api/sessions/${encodeURIComponent(sessionId)}/mcp-servers`,
      ),

    /** The names of the skills a run of the conversation can use now. */
    sessionSkills: (sessionId: string) =>
      request(
        Schema.Struct({ skills: Schema.Array(Schema.Struct({ name: Schema.String })) }),
        `/api/sessions/${encodeURIComponent(sessionId)}/skills`,
      ),

    /** Replaces the skills the conversation's editor turned off; its runs leave them out. */
    setDisabledSkills: (sessionId: string, names: ReadonlyArray<string>) =>
      request(
        DisabledSkills,
        `/api/sessions/${encodeURIComponent(sessionId)}/disabled-skills`,
        post(JSON.stringify({ names })),
      ),

    /** Names a conversation; `null` puts the automatic title back. */
    renameSession: (sessionId: string, title: string | null) =>
      send(
        SessionChange,
        SessionChange.cases.Rename.make({ title }),
        SessionSummary,
        `/api/sessions/${encodeURIComponent(sessionId)}`,
      ),

    /** Gives the conversation a model of its own, or with null lets it follow the engine's again. */
    setSessionModel: (sessionId: string, model: SessionModelInput) =>
      request(
        SessionSummary,
        `/api/sessions/${encodeURIComponent(sessionId)}/model`,
        post(JSON.stringify({ model })),
      ),

    sessionState: (sessionId: string) =>
      request(RunSummary, `/api/sessions/${encodeURIComponent(sessionId)}`),

    /**
     * Leaves a message for a conversation that is answering: it reaches the run at its next tool
     * call, or starts the next run, which the engine starts by itself. `steer` also cuts the answer
     * being written, unless a tool call has begun. Refused with `not_running` when nothing answers.
     */
    addQueuedMessage: (
      sessionId: string,
      message: {
        readonly text: string;
        readonly attachmentIds: readonly string[];
        readonly delivery: UserMessageDelivery;
      },
    ) =>
      request(
        Schema.Struct({ id: Schema.String }),
        `/api/sessions/${encodeURIComponent(sessionId)}/queued-messages`,
        post(JSON.stringify(message)),
      ),

    /** The conversation's left messages and where each one stands. */
    queuedMessages: (sessionId: string) =>
      request(
        QueuedMessagesSummary,
        `/api/sessions/${encodeURIComponent(sessionId)}/queued-messages`,
      ),

    /**
     * Takes a left message back out of the queue. Refused with `queued_message_delivered` once a run has
     * read it, `queued_message_reserved` while the next run is taking it, `queued_message_not_found` when it is gone.
     */
    removeQueuedMessage: (sessionId: string, messageId: string) =>
      send(
        QueuedMessageEditRequest,
        QueuedMessageEditRequest.cases.remove.make({}),
        Schema.Null,
        `/api/sessions/${encodeURIComponent(sessionId)}/queued-messages/${encodeURIComponent(messageId)}`,
      ),

    /** Stores an image a message will show; the engine reads its type from the bytes. */
    uploadAttachment: (bytes: Uint8Array<ArrayBuffer>) =>
      request(Schema.Struct({ id: Schema.String }), "/api/attachments", {
        method: "POST",
        headers: new Headers({ "Content-Type": "application/octet-stream" }),
        body: bytes,
      }),

    /** Puts an archived conversation back among the open ones. */
    restoreSession: (sessionId: string) =>
      send(
        SessionChange,
        SessionChange.cases.Archive.make({ archived: false }),
        Schema.Unknown,
        `/api/sessions/${encodeURIComponent(sessionId)}`,
      ),

    /** Moves the conversation between Chat and Goal, approves its Plan, or pauses its Goal. */
    changeGoalState: (sessionId: string, change: GoalStateChange) =>
      send(SessionChange, change, Schema.Unknown, `/api/sessions/${encodeURIComponent(sessionId)}`),

    /** The project's open Plans as boards, running boards first; no Goal tasks, only their counts. */
    projectBoards: (projectId: string) =>
      request(
        Schema.Array(ProjectBoardSummary),
        `/api/projects/${encodeURIComponent(projectId)}/boards`,
      ),

    /** The conversation's Plan as a board: its Goal tasks in Plan order. */
    board: (sessionId: string) =>
      request(BoardSummary, `/api/sessions/${encodeURIComponent(sessionId)}/board`),

    /** Whether the conversation's Goal runs as a Goal board now. */
    runningBoard: (sessionId: string) =>
      request(RunningBoardSummary, `/api/sessions/${encodeURIComponent(sessionId)}/running-board`),

    /**
     * Adds, edits, moves or cancels a Goal task as a person does on the board. A change to an executing
     * Goal task is stored as a request the Goal's planner resolves (`Requested`).
     */
    editBoard: (sessionId: string, edit: BoardEdit) =>
      send(
        BoardEditSchema,
        edit,
        BoardChangeAnswer,
        `/api/sessions/${encodeURIComponent(sessionId)}/board`,
      ),

    /**
     * Carries out what a person means by dragging a Goal task: hold, release, requeue, approve, reorder,
     * cancel it or move it to another conversation's Plan. The engine decides the Goal task's column and
     * refuses what the Goal task's state does not fit.
     */
    boardIntent: (sessionId: string, intent: BoardIntent) =>
      send(
        BoardIntentSchema,
        intent,
        BoardChangeAnswer,
        `/api/sessions/${encodeURIComponent(sessionId)}/running-board`,
      ),

    /** Runs the executing Plan as a Goal board; refused before the Plan is approved. */
    startBoard: (sessionId: string, approval?: GoalApproval) =>
      send(
        RunningBoardCommand,
        RunningBoardCommand.cases.Start.make(approval !== undefined ? { approval } : {}),
        BoardStarted,
        `/api/sessions/${encodeURIComponent(sessionId)}/running-board`,
      ),

    /** Runs Goal orchestration again after it stopped on exhausted retries or a defect. */
    restartGoalOrchestration: (sessionId: string) =>
      send(
        RunningBoardCommand,
        RunningBoardCommand.cases.RestartOrchestration.make({}),
        GoalOrchestrationRestarted,
        `/api/sessions/${encodeURIComponent(sessionId)}/running-board`,
      ),

    /** Runs again the Goal task, expected result and Goal Verifications that ended without a result. */
    retryVerification: (sessionId: string) =>
      send(
        RunningBoardCommand,
        RunningBoardCommand.cases.RetryVerification.make({}),
        VerificationRetryRequested,
        `/api/sessions/${encodeURIComponent(sessionId)}/running-board`,
      ),

    /** The project's Goals (by Goal instance) this Goal waits for to merge; empty lifts the wait. */
    setGoalDependencies: (sessionId: string, dependsOn: ReadonlyArray<string>) =>
      send(
        RunningBoardCommand,
        RunningBoardCommand.cases.SetDependencies.make({ dependsOn }),
        GoalDependencies,
        `/api/sessions/${encodeURIComponent(sessionId)}/running-board`,
      ),

    /**
     * Makes the branch checked out in the project now the Goal's target; refused once the Goal has
     * work of its own.
     */
    retargetGoal: (sessionId: string) =>
      send(
        RunningBoardCommand,
        RunningBoardCommand.cases.Retarget.make({}),
        GoalRetargeted,
        `/api/sessions/${encodeURIComponent(sessionId)}/running-board`,
      ),

    /** The board's Goal tasks and its Goal waiting for a person's decision. */
    decisions: (sessionId: string) =>
      request(
        Schema.Array(DeveloperDecisionRequest),
        `/api/sessions/${encodeURIComponent(sessionId)}/decisions`,
      ),

    /** A person's answer to one decision, for the facts they saw; the Goal task moves as it says. */
    answerDecision: (sessionId: string, requestId: string, answer: DecisionAnswerInput) =>
      Schema.encodeEffect(Schema.fromJsonString(DecisionAnswerInput))(answer).pipe(
        Effect.orDie,
        Effect.flatMap((body) =>
          request(
            DeveloperDecisionRequest,
            `/api/sessions/${encodeURIComponent(sessionId)}/decisions/${encodeURIComponent(requestId)}`,
            post(body),
          ),
        ),
      ),

    /** The conversation's Goal wiki: effective view, Overlay diff against Base, conflicts. */
    wiki: (sessionId: string) =>
      request(SessionWikiView, `/api/sessions/${encodeURIComponent(sessionId)}/wiki`),

    /** Locks the Goal's spec or opens it again. */
    changeWiki: (sessionId: string, command: WikiCommand) =>
      send(
        WikiCommand,
        command,
        WikiCommandResult,
        `/api/sessions/${encodeURIComponent(sessionId)}/wiki`,
      ),

    /** The Goal's domain questions, their answers, bundles and copy text. */
    questions: (sessionId: string) =>
      request(SessionQuestionsView, `/api/sessions/${encodeURIComponent(sessionId)}/questions`),

    /** A person's answer to one domain question, taken in as 4-A says. */
    answerQuestion: (sessionId: string, questionId: string, answer: QuestionAnswerRequest) =>
      send(
        QuestionAnswerRequest,
        answer,
        QuestionAnswer,
        `/api/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(questionId)}`,
      ),

    /** The Goal 병합 브리핑. */
    briefing: (sessionId: string) =>
      request(GoalMergeBriefingView, `/api/sessions/${encodeURIComponent(sessionId)}/briefing`),

    /**
     * Puts the conversation's Goal in front of `before`'s among the project's Goals, or last; the
     * project's boards take free slots in that order.
     */
    moveGoal: (projectId: string, sessionId: string, before: string | null) =>
      send(
        ProjectBoardCommand,
        ProjectBoardCommand.cases.MoveGoal.make({ sessionId, before }),
        Schema.Struct({ goalExecutionOrder: Schema.Array(Schema.String) }),
        `/api/projects/${encodeURIComponent(projectId)}/board-settings`,
      ),

    /**
     * A paid image made from `prompt` under the conversation's chat model and kept in the
     * conversation. `approved` is the user's yes to paying; a run on another provider is refused
     * with `image_approval_required` and its `approval` until that approval comes back with it.
     */
    generateImage: (
      sessionId: string,
      image: {
        readonly prompt: string;
        readonly approval?: CrossProviderImageRunApproval | undefined;
      },
    ) =>
      request(
        GeneratedImage,
        `/api/sessions/${encodeURIComponent(sessionId)}/images`,
        post(
          JSON.stringify({
            prompt: image.prompt,
            approved: true,
            runId: image.approval?.runId,
            crossProviderApproval: image.approval,
          }),
        ),
      ),

    /** Whether a Claude conversation may send image prompts to OpenAI: never, asking, or always. */
    setClaudeImageConsent: (mode: CrossProviderImageConsentMode) =>
      send(
        ImageSettingsCommand,
        ImageSettingsCommand.cases.cross_provider_image.make({ mode }),
        Schema.Unknown,
        "/api/settings/image",
      ),

    /** Shortens what the model reads of the conversation; nothing is deleted from memory. */
    compact: (sessionId: string) =>
      request(CompactSummary, `/api/sessions/${encodeURIComponent(sessionId)}/compact`, post("{}")),

    cancel: (sessionId: string) =>
      request(
        Schema.Unknown,
        `/api/sessions/${encodeURIComponent(sessionId)}/cancel`,
        post(JSON.stringify({})),
      ),

    /** Where the conversation's subagents stand, oldest first, without their tasks and answers. */
    subagentStatuses: (sessionId: string) =>
      request(
        Schema.Array(SubagentStatusView),
        `/api/sessions/${encodeURIComponent(sessionId)}/subagents/status`,
      ),

    /** One subagent and a page of its saved transcript messages. */
    subagentTranscript: (
      sessionId: string,
      subagentId: string,
      options?: { readonly limit?: number | undefined; readonly before?: string | undefined },
    ) => {
      const limit = options?.limit ?? 50;
      const before =
        options?.before === undefined ? "" : `&before=${encodeURIComponent(options.before)}`;
      return request(
        SubagentTranscript,
        `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subagentId)}?limit=${limit}${before}`,
      );
    },

    /** Sends a person's message to a subagent (queued, Goal task reopened, or routed to planner). */
    messageSubagent: (sessionId: string, subagentId: string, text: string) =>
      request(
        SubagentMessageSent,
        `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subagentId)}/messages`,
        post(JSON.stringify({ text })),
      ),

    /** Where a Goal task's work lives on disk (worktree folder and branch), or null when it has none. */
    goalTaskFolder: (sessionId: string, goalTaskId: string) =>
      request(
        Schema.NullOr(GoalTaskFolderView),
        `/api/sessions/${encodeURIComponent(sessionId)}/board/goal-tasks/${encodeURIComponent(goalTaskId)}/folder`,
      ),

    /** Calls waiting for the user that could not pause the run. */
    approvals: (sessionId: string) =>
      request(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            requester: ApprovalRequester,
            toolName: Schema.String,
            argumentsJson: Schema.String,
          }),
        ),
        `/api/sessions/${encodeURIComponent(sessionId)}/approvals`,
      ),

    answerApproval: (sessionId: string, approvalId: string, approved: boolean) =>
      request(
        Schema.Unknown,
        `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
        post(JSON.stringify({ approved })),
      ),
  };
}

export type EngineApi = ReturnType<typeof createEngineApiBody>;
