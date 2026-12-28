import { Effect, Function as EffectFunction, Match, Result, Schema } from "effect";
import {
  ProjectKanbanCommand,
  ProjectKanbanSettings,
  ProjectKnowledgeJobCommand,
  ProjectKnowledgeJobsView,
  ProjectSettings,
} from "../api/app-api/projects.ts";
import { CompatibleModelList, CompatibleTestResult } from "../api/app-api/providers.ts";
import {
  DecisionAnswerInput,
  EditorMcpServersRequest,
  KanbanCommand,
  QuestionAnswerRequest,
  SessionChange,
  SessionQuestionsView,
  SessionWikiView,
  SubagentTranscript,
  WikiCommand,
  WikiCommandResult,
} from "../api/app-api/sessions.ts";
import { PreReleaseBriefingView } from "../questions/briefing.ts";
import { QuestionAnswer } from "../questions/contracts.ts";
import {
  ConversationSettings,
  ConversationSettingsChange,
  EmbeddingCommand,
  ImageSettings,
  ImageSettingsCommand,
  ImportCommand,
  ImprovementStatus,
  InterpretationOverview,
  KagiCommand,
  KanbanSettings,
  KanbanSettingsCommand,
  RecallSettings,
  ScanCommand,
  SkillRouterSettings,
} from "../api/app-api/settings.ts";
import { ImportOverview } from "../imports/contracts.ts";
import { ScanState } from "../improve/contracts.ts";
import { KagiStatus } from "../kagi/contracts.ts";
import { QueueEditRequest } from "../queue/queue-state.ts";
import {
  CardFolderView,
  DeveloperDecisionRequest,
  KanbanCardView,
  KanbanMode,
  KanbanScheduleView,
  KanbanStarted,
} from "../kanban/contracts.ts";
import { VerdictFailure } from "../kanban/failures.ts";
import { type EditorMcpServer, EditorMcpServerView } from "../mcp/contracts.ts";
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
  CompatibleModel,
  type CompatibleModelInput,
} from "../providers/openai-compatible-config.ts";
import { ApprovalRequester } from "../approvals/relayed-state.ts";
import type { CrossProviderMediaConsentMode } from "../config/contracts.ts";
import { CrossProviderMediaRunApproval } from "../providers/image-media-contracts.ts";
import { LoopHealth } from "../runtime/loop-health.ts";
import type { UserMessageDelivery } from "../sessions/message-delivery.ts";
import { SkillCatalog } from "../skills/contracts.ts";
import { SubagentMessageSent, SubagentStatusView } from "../subagents/subagent-state.ts";
import { CardRisk, CardStatus } from "../workflow/card.ts";
import {
  BoardEdit as BoardEditSchema,
  type BoardEdit,
  BoardIntent as BoardIntentSchema,
  type BoardIntent,
  PlanStatus,
} from "../workflow/contracts.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/** Where the running app is, unless `CONTEXT_AGENT_URL` says otherwise. */
export const defaultAppUrl = "http://127.0.0.1:5173";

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
const CompatibleAccountSummary = Schema.Struct({
  accounts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      selected: Schema.optional(Schema.Boolean),
      baseUrl: Schema.optional(Schema.String),
      hasApiKey: Schema.optional(Schema.Boolean),
      models: Schema.optional(Schema.Array(CompatibleModel)),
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
  /** The model it runs on; null follows the app's selected model. */
  model: Schema.optional(Schema.NullOr(ModelSelectionSummary)),
});
/**
 * A provider's models as `/api/models` lists them, and the app's selection when that provider is
 * the one the app runs on (null otherwise).
 */
const ModelCatalog = Schema.Struct({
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
 * The app's current provider and the case of its connection: the bridge needs whether it is
 * signed in, and which provider to name when it is not. Asked without a provider, `/api/auth`
 * answers for the provider the app's runs use.
 */
export const AuthSummary = JsonTaggedUnion({
  "signed-out": { provider: ProviderId },
  pending: { provider: ProviderId },
  "signed-in": { provider: ProviderId },
  error: { provider: ProviderId },
});
const RunSummary = Schema.Struct({
  running: Schema.NullOr(Schema.Struct({ runId: Schema.String })),
  /** The newest run and whether it still goes: `running` from the moment the app records it. */
  lastRun: Schema.NullOr(Schema.Struct({ runId: Schema.String, status: Schema.String })),
  /** `chat` for a plain conversation; any other phase is a Goal in some state. */
  workflow: Schema.Struct({
    phase: Schema.String,
    goal: Schema.NullOr(Schema.Struct({ statement: Schema.String, status: Schema.String })),
    /** A ready Plan waits for review even when the permission mode approves it; absent is false. */
    stageOnly: Schema.optional(Schema.Boolean),
    /** The Plan's cards in their order, each with the board column it stands in. */
    plan: Schema.NullOr(
      Schema.Struct({
        /** `draft` and `ready` wait for approval; `executing` runs on the board. */
        status: Schema.String,
        summary: Schema.String,
        steps: Schema.Array(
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
const QueueSummary = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      /** `waiting` until a run reads it; `delivered` names that run once the app has claimed it. */
      state: Schema.Struct({
        _tag: Schema.String,
        runId: Schema.optional(Schema.NullOr(Schema.String)),
      }).pipe(Schema.encodeKeys({ _tag: "type" })),
    }),
  ),
});
const CompactSummary = Schema.Struct({ tokensBefore: Schema.Finite, tokensAfter: Schema.Finite });
/**
 * The conversation's Plan as a board: its cards in Plan order, each with its column, its contract
 * and whether a hold or a pending approval keeps it from running. Null `plan` before the Goal has
 * one.
 */
const BoardSummary = Schema.Struct({
  plan: Schema.NullOr(
    Schema.Struct({ version: Schema.Int, status: PlanStatus, summary: Schema.String }),
  ),
  cards: Schema.Array(
    Schema.Struct({
      card: Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        description: Schema.String,
        status: CardStatus,
        dependsOn: Schema.Array(Schema.String),
        acceptanceCriteria: Schema.Array(Schema.String),
        boundaries: Schema.optionalKey(Schema.Array(Schema.String)),
        risk: Schema.optionalKey(CardRisk),
        requiredEvidence: Schema.optionalKey(Schema.Array(Schema.String)),
        developerDecision: Schema.optionalKey(Schema.String),
        hold: Schema.optionalKey(Schema.Struct({ at: Schema.String })),
        approval: Schema.optionalKey(Schema.Struct({ at: Schema.String })),
      }),
    }),
  ),
});
export type BoardSummary = typeof BoardSummary.Type;
/**
 * One conversation's Plan among its project's boards, without its cards: the cards in each column
 * and those waiting for approval. A Plan that ended is not listed.
 */
const ProjectBoardSummary = Schema.Struct({
  sessionId: Schema.String,
  sessionTitle: Schema.NullOr(Schema.String),
  plan: Schema.Struct({ version: Schema.Int, status: PlanStatus, summary: Schema.String }),
  counts: Schema.Record(CardStatus, Schema.Finite),
  kanbanActive: Schema.Boolean,
  /** The conversation's place among the project's Goals, from 0: the order boards take turns in. */
  rank: Schema.Finite,
  awaitingApproval: Schema.Array(Schema.Struct({ cardId: Schema.String, title: Schema.String })),
});
export type ProjectBoardSummary = typeof ProjectBoardSummary.Type;
/**
 * Whether the conversation's Goal runs as a kanban board, whose loop assigns the cards, and while
 * it does, how its loop stands, which outcomes wait for a new check and how the project schedules
 * the Goal.
 */
const KanbanSummary = Schema.Union([
  Schema.Struct({ active: Schema.Literal(false) }),
  Schema.Struct({
    active: Schema.Literal(true),
    goalInstanceId: Schema.String,
    mode: KanbanMode,
    loop: LoopHealth,
    plannerStalled: Schema.Boolean,
    goalPaused: Schema.Boolean,
    allHeld: Schema.Boolean,
    unjudgedCards: Schema.Array(Schema.Struct({ cardId: Schema.String })).pipe(
      Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
    ),
    unjudgedOutcomes: Schema.Array(Schema.Struct({ outcomeId: Schema.String })),
    goalCheck: Schema.NullOr(Schema.Struct({ failure: VerdictFailure, needsUser: Schema.Boolean })),
    schedule: Schema.NullOr(KanbanScheduleView),
    cards: Schema.Array(KanbanCardView),
  }),
]);
export type KanbanSummary = typeof KanbanSummary.Type;
/** A board change saved (`Applied`), or stored as a request for an executing card (`Requested`). */
const BoardChangeAnswer = Schema.Struct({ _tag: Schema.Literals(["Applied", "Requested"]) }).pipe(
  Schema.encodeKeys({ _tag: "type" }),
);
/** A change of a conversation's mode (`Move`) or of its Goal's run (`Control`). */
export type WorkflowChange =
  | {
      readonly _tag: "Move";
      readonly move: "chat" | "goal" | "run";
      /** With `goal`: stop at a ready Plan for review; absent keeps the current value. */
      readonly stageOnly?: boolean;
    }
  | { readonly _tag: "Control"; readonly workflowAction: "pause" | "resume" | "stop" };
const ErrorBody = Schema.Struct({
  error: Schema.String,
  /** A refusal's own reason, when the app sends one (`project_rejected` names why). */
  reason: Schema.optional(Schema.String),
  /** The run approval an `image_approval_required` refusal gives back to be approved. */
  approval: Schema.optional(CrossProviderMediaRunApproval),
});
/**
 * A generated image as the bridge shows it: the stored file the reply embeds, the model that made
 * it and what the run is thought to have cost.
 */
const GeneratedImageSummary = Schema.Struct({
  file: Schema.String,
  executorMediaModel: Schema.String,
  estimatedCostUsd: Schema.optional(Schema.Finite),
});
export type GeneratedImageSummary = typeof GeneratedImageSummary.Type;
/** A model choice the bridge passes through; the app validates it against its own catalog. */
export const ModelSelectionInput = Schema.Union([ModelSelectionSummary, Schema.Null]);

export type ProjectSummary = typeof ProjectSummary.Type;
export type SessionSummary = typeof SessionSummary.Type;
export type SessionModelInput = typeof ModelSelectionInput.Type;
/** A model a conversation runs on: its provider, endpoint account, model and effort. */
export type SessionModel = typeof ModelSelectionSummary.Type;
export type ModelCatalog = typeof ModelCatalog.Type;

/** The app answered with an error, or could not be reached (`unreachable`). */
export const AppRequestReason = Schema.TaggedUnion({
  TransportFailed: {},
  RequestRejected: {},
  InvalidResponse: {},
});

export class AppRequestFailed extends Schema.TaggedError<
  AppRequestFailed,
  { readonly brand: unique symbol }
>()("AppRequestFailed", {
  status: Schema.Finite,
  code: Schema.String,
  message: Schema.String,
  reason: AppRequestReason,
  /** The refusal's own reason from the app's error body, when it named one. */
  refusalReason: Schema.optional(Schema.String),
  /** The run approval an `image_approval_required` refusal gives back to be approved. */
  approval: Schema.optional(CrossProviderMediaRunApproval),
}) {}

/** The app refused a request with `code`, or could not be reached (`unreachable`, status 0). */
export const requestFailure = ({
  status,
  code,
  reason,
  refusalReason,
  approval,
}: {
  readonly status: number;
  readonly code: string;
  readonly reason: keyof typeof AppRequestReason.cases;
  readonly refusalReason?: string | undefined;
  readonly approval?: CrossProviderMediaRunApproval | undefined;
}) =>
  AppRequestFailed.make({
    status,
    code,
    message: `${code} (${status})`,
    reason: AppRequestReason.cases[reason].make({}),
    ...optionalProperty("refusalReason", refusalReason),
    ...optionalProperty("approval", approval),
  });

/**
 * The app's HTTP API as the ACP bridge uses it. The bridge owns no storage: the app process
 * keeps the database, the vector index and the providers' connections, so sessions started from an
 * editor are the same sessions the web page shows.
 */
export const createAppApi: {
  (baseUrl: string): ReturnType<typeof createAppApiBody>;
  (baseUrl: string, fetcher: typeof fetch): ReturnType<typeof createAppApiBody>;
  (fetcher: typeof fetch): (baseUrl: string) => ReturnType<typeof createAppApiBody>;
} = EffectFunction.dual((args) => Schema.is(Schema.String)(args[0]), createAppApiBody);
function createAppApiBody(baseUrl: string, fetcher: typeof fetch = fetch) {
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
  /** Posts `value` as the app API's endpoint decodes `body`, and reads the answer as `response`. */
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
      CompatibleAccountSummary,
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

    /** A project's protected branches and Goal order. */
    projectKanban: (projectId: string) =>
      request(ProjectKanbanSettings, `/api/projects/${encodeURIComponent(projectId)}/kanban`),

    /** A project's knowledge base batch job coverage and running states. */
    projectKnowledgeJobs: (projectId: string) =>
      request(
        ProjectKnowledgeJobsView,
        `/api/projects/${encodeURIComponent(projectId)}/knowledge-jobs`,
      ),

    /** Starts or stops a project's provenance tracking or LLM Wiki compilation job. */
    projectKnowledgeJobAction: (projectId: string, command: ProjectKnowledgeJobCommand) =>
      send(
        ProjectKnowledgeJobCommand,
        command,
        ProjectKnowledgeJobsView,
        `/api/projects/${encodeURIComponent(projectId)}/knowledge-jobs`,
      ),

    /** Replaces the branches the project's Goals never auto-merge into. */
    setProtectedBranches: (projectId: string, protectedBranches: ReadonlyArray<string>) =>
      send(
        ProjectKanbanCommand,
        ProjectKanbanCommand.cases.SetProtectedBranches.make({
          protectedBranches: [...protectedBranches],
        }),
        ProjectKanbanSettings,
        `/api/projects/${encodeURIComponent(projectId)}/kanban`,
      ),

    /** Skills available to conversations in the project. */
    projectSkills: (projectId: string) =>
      request(SkillCatalog, `/api/projects/${encodeURIComponent(projectId)}/skills`),

    /**
     * A provider's models and, when the app runs on that provider, its selected one. A compatible
     * `account` lists that endpoint's models. Refused while the provider is signed out.
     */
    models: (target: { readonly provider: string; readonly account?: string | undefined }) =>
      request(
        ModelCatalog,
        `/api/models?provider=${encodeURIComponent(target.provider)}${
          target.account === undefined ? "" : `&account=${encodeURIComponent(target.account)}`
        }`,
      ),

    /** The app's release, as its build named it. */
    version: request(Schema.Struct({ release: Schema.String }), "/api/version"),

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
    selectCompatibleAccount: selectCompatibleEndpoint,

    /**
     * Checks and saves the app's global selected model; compatible selections switch to the named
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
     * Saves one role's model (`planner`, `executor`, `verifier`, `skillRouter`, `improvement`) via its
     * `/api/settings/*` endpoint. Null turns `skillRouter` off and returns others to the default model.
     */
    setRoleModel: (role: ModelRole, selection: ModelSelection | null) =>
      Match.value(role).pipe(
        Match.when("skillRouter", () =>
          request(
            SkillRouterSettings,
            "/api/settings/skill-router",
            post(JSON.stringify({ model: selection })),
          ).pipe(Effect.map(({ model }) => model)),
        ),
        Match.when("improvement", () =>
          request(
            SkillRouterSettings,
            "/api/settings/improvement-model",
            post(JSON.stringify({ model: selection })),
          ).pipe(Effect.map(({ model }) => model)),
        ),
        Match.whenOr("planner", "executor", "verifier", (kanbanRole) =>
          send(
            KanbanSettingsCommand,
            KanbanSettingsCommand.cases.SetRoleModel.make({ role: kanbanRole, selection }),
            KanbanSettings,
            "/api/settings/kanban",
          ).pipe(Effect.map(({ roleModels }) => roleModels[kanbanRole])),
        ),
        Match.exhaustive,
      ),

    /** Each account's quota as its provider reports it, or why it is unknown. */
    accountQuota: (provider: SubscriptionAccountProvider) =>
      request(SubscriptionQuotaReport, `/api/accounts/quota?provider=${provider}`),

    /** The kanban settings, with the planner's, executor's and verifier's own models. */
    kanbanSettings: request(KanbanSettings, "/api/settings/kanban"),

    /** Changes kanban concurrency, project order, or a role model. */
    setKanbanSettings: (command: KanbanSettingsCommand) =>
      send(KanbanSettingsCommand, command, KanbanSettings, "/api/settings/kanban"),

    /** How long conversations are made to fit the model. */
    conversationSettings: request(ConversationSettings, "/api/settings/conversation"),

    /** Sets the context engine, or the share (0-50%) where it starts summarizing. */
    setConversationSettings: (change: ConversationSettingsChange) =>
      send(ConversationSettingsChange, change, ConversationSettings, "/api/settings/conversation"),

    /** Which memory a run may reach beyond its own project. */
    recallSettings: request(RecallSettings, "/api/settings/recall"),

    /** Updates cross-project recall or external-agent memory settings; omitted fields stay as they are. */
    setRecallSettings: (patch: {
      readonly crossProjectRecall?: boolean | undefined;
      readonly externalAgentMemory?: boolean | undefined;
    }) => request(RecallSettings, "/api/settings/recall", post(JSON.stringify(patch))),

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

    /** Transcript import overview, sources, unplaced folders, failures, and watch status. */
    importSettings: request(ImportOverview, "/api/settings/imports"),

    /** Starts, enables, disables, restarts watch, or toggles interpretation for transcript imports. */
    importAction: (command: ImportCommand) =>
      send(ImportCommand, command, ImportOverview, "/api/settings/imports"),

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

    /** The skill router's own model; null turns the skill router off. */
    skillRouterSettings: request(SkillRouterSettings, "/api/settings/skill-router"),

    /** The improvement scan's own model; null runs it on the selected model. */
    improvementModelSettings: request(SkillRouterSettings, "/api/settings/improvement-model"),

    /**
     * The app's selected model when it runs on `provider`, else null. Refused while the provider
     * is signed out, as its catalog is.
     */
    selectedModel: (provider: SubscriptionAccountProvider) =>
      request(ModelCatalog, `/api/models?provider=${provider}`).pipe(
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

    /** Ends the provider's login, so the app stops waiting for its browser. */
    cancelAccountLogin: (provider: SubscriptionAccountProvider) =>
      request(
        SubscriptionAccountsView,
        "/api/accounts",
        post(JSON.stringify({ provider, intent: "cancel" })),
      ),

    /** The OpenAI-compatible endpoints the app has registered. */
    compatibleAccounts: request(
      CompatibleAccountSummary,
      "/api/accounts?provider=openai-compatible",
    ),

    /** Renames a subscription account or compatible endpoint profile. */
    renameAccount: (provider: ProviderId, accountId: string, label: string) =>
      provider === "openai-compatible"
        ? request(
            CompatibleAccountSummary,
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
        CompatibleAccountSummary,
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
        CompatibleAccountSummary,
        "/api/accounts",
        post(
          JSON.stringify({ provider: "openai-compatible", intent: "connect", accountId, baseUrl }),
        ),
      ),

    /** Removes a compatible endpoint. */
    removeCompatibleEndpoint: (accountId: string) =>
      request(
        CompatibleAccountSummary,
        "/api/accounts",
        post(JSON.stringify({ provider: "openai-compatible", intent: "remove", accountId })),
      ),

    /** Reads the model catalog published by a compatible endpoint. */
    discoverCompatibleModels: (accountId: string) =>
      request(
        CompatibleModelList,
        "/api/accounts",
        post(JSON.stringify({ provider: "openai-compatible", intent: "discover", accountId })),
      ),

    /** Registers or updates a model on a compatible endpoint. */
    saveCompatibleModel: (accountId: string, model: CompatibleModelInput) =>
      request(
        CompatibleAccountSummary,
        "/api/accounts",
        post(
          JSON.stringify({ provider: "openai-compatible", intent: "save-model", accountId, model }),
        ),
      ),

    /** Removes a registered model from a compatible endpoint. */
    removeCompatibleModel: (accountId: string, modelId: string) =>
      request(
        CompatibleAccountSummary,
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
    testCompatibleModel: (accountId: string, modelId: string) =>
      request(
        CompatibleTestResult,
        "/api/accounts",
        post(JSON.stringify({ provider: "openai-compatible", intent: "test", accountId, modelId })),
      ),

    /**
     * Registers a folder as a project (decided 2026-12-02: a client that opens a folder may
     * register it). The app's own path checks still apply; the refusal's reason travels on
     * `refusalReason`.
     */
    addProject: (root: string) =>
      request(ProjectSummary, "/api/projects", post(JSON.stringify({ root }))),

    /**
     * Starts a conversation. An omitted title lets the app name it from the first message, an
     * omitted model starts it on the app's selected one, an omitted mode follows the project's.
     * The app refuses a model it cannot run before it creates anything.
     */
    createSession: (
      projectId: string,
      settings: {
        readonly title?: string | undefined;
        readonly model?: SessionModelInput | undefined;
        readonly permissionMode?: PermissionMode | undefined;
        /** Another checkout of the project's repository to run in; the app checks that it is one. */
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
     * when it is left out), running in `worktreePath`; the app checks the folder as it does for a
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
     * them. The app keeps them in memory and answers their names and transports only.
     */
    setSessionMcpServers: (sessionId: string, servers: ReadonlyArray<EditorMcpServer>) =>
      send(
        EditorMcpServersRequest,
        { servers },
        Schema.Struct({ servers: Schema.Array(EditorMcpServerView) }),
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
        Schema.Struct({ names: Schema.Array(Schema.String) }),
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

    /** Gives the conversation a model of its own, or with null lets it follow the app's again. */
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
     * call, or starts the next run, which the app starts by itself. `interrupt` also cuts the answer
     * being written, unless a tool call has begun. Refused with `not_running` when nothing answers.
     */
    enqueue: (
      sessionId: string,
      message: {
        readonly text: string;
        readonly attachmentIds: readonly string[];
        readonly delivery: UserMessageDelivery;
      },
    ) =>
      request(
        Schema.Struct({ id: Schema.String }),
        `/api/sessions/${encodeURIComponent(sessionId)}/queue`,
        post(JSON.stringify(message)),
      ),

    /** The conversation's left messages and where each one stands. */
    queue: (sessionId: string) =>
      request(QueueSummary, `/api/sessions/${encodeURIComponent(sessionId)}/queue`),

    /**
     * Takes a left message back out of the queue. Refused with `queue_delivered` once a run has
     * read it, `queue_reserved` while the next run is taking it, `queue_not_found` when it is gone.
     */
    removeQueued: (sessionId: string, messageId: string) =>
      send(
        QueueEditRequest,
        QueueEditRequest.cases.remove.make({}),
        Schema.Null,
        `/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(messageId)}`,
      ),

    /** Stores an image a message will show; the app reads its type from the bytes. */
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
    changeWorkflow: (sessionId: string, change: WorkflowChange) =>
      send(SessionChange, change, Schema.Unknown, `/api/sessions/${encodeURIComponent(sessionId)}`),

    /** The project's open Plans as boards, running boards first; no cards, only their counts. */
    projectBoards: (projectId: string) =>
      request(
        Schema.Array(ProjectBoardSummary),
        `/api/projects/${encodeURIComponent(projectId)}/boards`,
      ),

    /** The conversation's Plan as a board: its cards in Plan order. */
    board: (sessionId: string) =>
      request(BoardSummary, `/api/sessions/${encodeURIComponent(sessionId)}/board`),

    /** Whether the conversation's Goal runs as a kanban board now. */
    kanban: (sessionId: string) =>
      request(KanbanSummary, `/api/sessions/${encodeURIComponent(sessionId)}/kanban`),

    /**
     * Adds, edits, moves or cancels a card as a person does on the board. A change to an executing
     * card is stored as a request the Goal's planner resolves (`Requested`).
     */
    editBoard: (sessionId: string, edit: BoardEdit) =>
      send(
        BoardEditSchema,
        edit,
        BoardChangeAnswer,
        `/api/sessions/${encodeURIComponent(sessionId)}/board`,
      ),

    /**
     * Carries out what a person means by dragging a card: hold, release, requeue, approve, reorder,
     * cancel it or move it to another conversation's Plan. The app decides the card's column and
     * refuses what the card's state does not fit.
     */
    boardIntent: (sessionId: string, intent: BoardIntent) =>
      send(
        BoardIntentSchema,
        intent,
        BoardChangeAnswer,
        `/api/sessions/${encodeURIComponent(sessionId)}/kanban`,
      ),

    /** Runs the executing Plan as a kanban board; refused before the Plan is approved. */
    startKanban: (sessionId: string) =>
      send(
        KanbanCommand,
        KanbanCommand.cases.Start.make({}),
        KanbanStarted,
        `/api/sessions/${encodeURIComponent(sessionId)}/kanban`,
      ),

    /** Runs the board's loop again after it stopped on exhausted retries or a defect. */
    restartKanbanLoop: (sessionId: string) =>
      send(
        KanbanCommand,
        KanbanCommand.cases.RestartLoop.make({}),
        Schema.Struct({ restarted: Schema.Literal(true) }),
        `/api/sessions/${encodeURIComponent(sessionId)}/kanban`,
      ),

    /** Checks again the card, outcome, and Goal checks whose last check ended without a verdict. */
    recheckChecks: (sessionId: string) =>
      send(
        KanbanCommand,
        KanbanCommand.cases.RecheckChecks.make({}),
        Schema.Struct({ rechecked: Schema.Literal(true) }),
        `/api/sessions/${encodeURIComponent(sessionId)}/kanban`,
      ),

    /** The project's Goals (by Goal instance) this Goal waits for to merge; empty lifts the wait. */
    setGoalDependencies: (sessionId: string, dependsOn: ReadonlyArray<string>) =>
      send(
        KanbanCommand,
        KanbanCommand.cases.SetDependencies.make({ dependsOn }),
        Schema.Struct({ dependsOn: Schema.Array(Schema.String) }),
        `/api/sessions/${encodeURIComponent(sessionId)}/kanban`,
      ),

    /**
     * Makes the branch checked out in the project now the Goal's target; refused once the Goal has
     * work of its own.
     */
    retargetKanban: (sessionId: string) =>
      send(
        KanbanCommand,
        KanbanCommand.cases.Retarget.make({}),
        Schema.Struct({ targetBranch: Schema.String, goalHead: Schema.String }),
        `/api/sessions/${encodeURIComponent(sessionId)}/kanban`,
      ),

    /** The board's cards and its Goal waiting for a person's decision. */
    decisions: (sessionId: string) =>
      request(
        Schema.Array(DeveloperDecisionRequest),
        `/api/sessions/${encodeURIComponent(sessionId)}/decisions`,
      ),

    /** A person's answer to one decision, for the facts they saw; the card moves as it says. */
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

    /** Locks the Goal's spec (Checkpoint ①) or opens it again. */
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

    /** The Goal's 배포 전 브리핑 (Checkpoint ②). */
    briefing: (sessionId: string) =>
      request(PreReleaseBriefingView, `/api/sessions/${encodeURIComponent(sessionId)}/briefing`),

    /**
     * Puts the conversation's Goal in front of `before`'s among the project's Goals, or last; the
     * project's boards take free slots in that order.
     */
    moveGoal: (projectId: string, sessionId: string, before: string | null) =>
      send(
        ProjectKanbanCommand,
        ProjectKanbanCommand.cases.MoveGoal.make({ sessionId, before }),
        Schema.Struct({ goalOrder: Schema.Array(Schema.String) }),
        `/api/projects/${encodeURIComponent(projectId)}/kanban`,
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
        readonly approval?: CrossProviderMediaRunApproval | undefined;
      },
    ) =>
      request(
        GeneratedImageSummary,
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
    setClaudeImageConsent: (mode: CrossProviderMediaConsentMode) =>
      send(
        ImageSettingsCommand,
        ImageSettingsCommand.cases.cross_provider_media.make({ mode }),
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

    /** Sends a person's message to a subagent (queued, card reopened, or routed to planner). */
    messageSubagent: (sessionId: string, subagentId: string, text: string) =>
      request(
        SubagentMessageSent,
        `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subagentId)}/messages`,
        post(JSON.stringify({ text })),
      ),

    /** Where a card's work lives on disk (worktree folder and branch), or null when it has none. */
    cardFolder: (sessionId: string, cardId: string) =>
      request(
        Schema.NullOr(CardFolderView),
        `/api/sessions/${encodeURIComponent(sessionId)}/kanban/cards/${encodeURIComponent(cardId)}/folder`,
      ),

    /** Calls of subagents and external agents waiting for the user. */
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

export type AppApi = ReturnType<typeof createAppApiBody>;
