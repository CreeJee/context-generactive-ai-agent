import {
  type CallToolResult,
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  McpServer,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import {
  Array as Arr,
  Cause,
  Effect,
  FileSystem,
  HashMap,
  Match,
  Option,
  Result,
  Schema,
  Struct,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import type { AppApi, AppRequestFailed, ProjectSummary, RunSummary } from "../acp/app-api.ts";
import { SessionChange, type SubagentTranscript } from "../api/app-api/sessions.ts";
import { ProjectKnowledgeJobCommand, ProjectKnowledgeJobsView } from "../api/app-api/projects.ts";
import {
  EmbeddingCommand,
  ImageSettingsCommand,
  ImportCommand,
  KagiCommand,
  KanbanSettingsCommand,
  ScanCommand,
} from "../api/app-api/settings.ts";
import {
  CrossProviderMediaConsentMode,
  EmbeddingChoice,
  KanbanConcurrency,
  ContextEngineId,
  SummaryStartPercent,
} from "../config/contracts.ts";
import { StorageRoot } from "../config/storage-root.ts";
import { ImportOverview } from "../imports/contracts.ts";
import { ScanState } from "../improve/contracts.ts";
import {
  BoardChange,
  type BoardChangeRefused,
  DecisionReply,
  type GoalBoard,
  goalBoard,
  type GoalBoardApi,
  type ShownCard,
  type ShownDecision,
} from "../goal-board/goal-board.ts";
import { goalBranchOf } from "../goal-board/goal-branch.ts";
import { AppEvents } from "../events/app-events.ts";
import { GoalMergeState, ProtectedBranches } from "../kanban/contracts.ts";
import { CardHoldReason, VerdictFailure } from "../kanban/failures.ts";
import { KanbanBoardActions } from "../kanban/board-actions.ts";
import { KanbanOrchestrator } from "../kanban/orchestrator.ts";
import {
  DownloadPurpose,
  EmbeddingOverview,
  ModelDownload,
} from "../memory/embedding/contracts.ts";
import { readStructuredEvidence, traceStructuredEvidence } from "../memory/evidence.ts";
import type { Graph } from "../memory/graph.ts";
import type { Interpretations } from "../memory/interpretations.ts";
import type { Nodes } from "../memory/nodes.ts";
import { MemorySearch } from "../memory/search.ts";
import { SubscriptionQuotaReport } from "../oauth/contracts.ts";
import { optionalProperty } from "../optional-property.ts";
import {
  ModelRole,
  ModelSelection,
  type ModelSelection as ModelSelectionType,
  ProviderId,
  SubscriptionAccountProvider,
} from "../providers/contracts.ts";
import { CompatibleModelInput } from "../providers/openai-compatible-config.ts";
import { roleSlotAccountMode } from "../providers/role-account-pins.ts";
import {
  type ListedProject,
  PermissionMode,
  ProjectPermissionMode,
} from "../projects/contracts.ts";
import { projectOfFolder } from "../projects/folder-project.ts";
import {
  ProjectVocabularyTerms,
  SaveVocabularyInput,
  saveVocabularySpec,
} from "../projects/vocabulary-terms.ts";
import { preReleaseBriefing } from "../questions/briefing.ts";
import type { DomainQuestion } from "../questions/contracts.ts";
import { allCopyText, questionBundles } from "../questions/markdown.ts";
import { GoalQuestions } from "../questions/questions.ts";
import { path } from "../runtime/synchronous-path.ts";
import { UserMessageDelivery } from "../sessions/message-delivery.ts";
import { findMemoryUse, readEvidence, traceEvidence } from "../tools/memory.ts";
import { type Adr, AdrStatus } from "../wiki/contracts.ts";
import { type Overlay, Wiki } from "../wiki/wiki.ts";
import { engineMcpToken, mcpTokenFile } from "./token.ts";
import { waitForBoard } from "./wait-board.ts";

/** The services the memory tools read with: the search, and what reading and tracing a node use. */
type MemoryReads = MemorySearch | Nodes | Graph | Interpretations;

/** What the wiki tools read with: the wiki, and the store that names a conversation's Goal. */
type WikiReads = Wiki | ProjectVocabularyTerms | SqlClient.SqlClient;

/** What the question, briefing and Overlay tools use besides the wiki's. */
type FactoryUses = GoalQuestions | KanbanBoardActions | KanbanOrchestrator | AppEvents;

/**
 * The engine's MCP endpoint: Goals, their boards and stored memory as tools for other agents (a
 * Claude or Codex thread in t3code, any MCP client on this computer). The tools hold no engine
 * logic: the board goes through the app's HTTP API as the `/board` command does, and memory
 * through the same search `find_memory` runs.
 */

/** The app API calls the tools make: the board's, and the ones that list Goals. */
export type EngineMcpApi = GoalBoardApi &
  Pick<
    AppApi,
    | "version"
    | "sessionState"
    | "sessions"
    | "createSession"
    | "changeWorkflow"
    | "models"
    | "subscriptionAccounts"
    | "selectAccount"
    | "compatibleAccounts"
    | "selectCompatibleAccount"
    | "selectDefaultModel"
    | "setRoleModel"
    | "setSessionModel"
    | "accountQuota"
    | "kanbanSettings"
    | "skillRouterSettings"
    | "improvementModelSettings"
    | "selectedModel"
    | "listedProjects"
    | "addProject"
    | "updateProject"
    | "projectKanban"
    | "projectKnowledgeJobs"
    | "projectKnowledgeJobAction"
    | "setProtectedBranches"
    | "setKanbanSettings"
    | "conversationSettings"
    | "setConversationSettings"
    | "recallSettings"
    | "setRecallSettings"
    | "embeddingSettings"
    | "embeddingAction"
    | "modelDownloads"
    | "retryModelDownload"
    | "interpretationSettings"
    | "retryInterpretation"
    | "importSettings"
    | "importAction"
    | "kagiSettings"
    | "kagiAction"
    | "imageSettings"
    | "imageAction"
    | "improvements"
    | "improvementScan"
    | "renameAccount"
    | "createCompatibleEndpoint"
    | "connectCompatibleEndpoint"
    | "removeCompatibleEndpoint"
    | "discoverCompatibleModels"
    | "saveCompatibleModel"
    | "removeCompatibleModel"
    | "testCompatibleModel"
    | "subagentStatuses"
    | "subagentTranscript"
    | "messageSubagent"
    | "cardFolder"
    | "answerApproval"
    | "enqueue"
    | "queue"
    | "removeQueued"
    | "setSessionPermissionMode"
    | "sessionSkills"
    | "setDisabledSkills"
    | "renameSession"
    | "cancel"
    | "compact"
  >;

const Folder = Schema.String.annotate({
  description:
    "An absolute path in the project: its root, a folder inside it, or the top of a git worktree of its repository. Your working folder.",
});
const Conversation = Schema.String.annotate({
  description: "The engine conversation the Goal belongs to, as list_goals names it.",
});

const ListGoalsInput = Schema.Struct({ folder: Schema.optionalKey(Folder) });
const StartGoalInput = Schema.Struct({
  conversation: Schema.optionalKey(Conversation),
  folder: Schema.optionalKey(Folder),
  title: Schema.optionalKey(
    Schema.String.annotate({ description: "The title of a conversation made for the folder." }),
  ),
  stageOnly: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Stop at a ready Plan for review even when the permission mode approves it. Omitted on a planning conversation keeps its current value.",
    }),
  ),
});
const ReadBoardInput = Schema.Struct({
  conversation: Conversation,
  view: Schema.optionalKey(
    Schema.Literals(["summary", "full"]).annotate({
      description:
        "`summary` keeps on each card only number, id, title, status, dependsOn, risk, held, awaitingApproval, failures, notBefore, stop and commitSha; `full` (the default) keeps every field.",
    }),
  ),
});
const WaitBoardInput = Schema.Struct({
  conversation: Conversation,
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 120_000 })).annotate({
      description: "How long to wait in milliseconds; 30000 when left out.",
    }),
  ),
  waitForChange: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "true waits until the board changes even when a reason already holds; false (the default) answers at once when one holds.",
    }),
  ),
});
const ChangeBoardInput = Schema.Struct({ conversation: Conversation, change: BoardChange });
const AnswerDecisionInput = Schema.Struct({ conversation: Conversation, ...DecisionReply.fields });
const FindMemoryInput = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "What to look up: a topic, a decision, a name, a question.",
  }),
  folder: Folder,
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })).annotate({
      description: "How many matches to return; 8 when left out.",
    }),
  ),
});
const WikiConversation = Schema.optionalKey(
  Conversation.annotate({
    description:
      "An engine conversation of the folder's project, as list_goals names it: its Goal's Overlay is shown on top of Base. Without it, or for a conversation of another project or without a Goal, Base alone.",
  }),
);
const ListWikiInput = Schema.Struct({ folder: Folder, conversation: WikiConversation });
const ReadWikiPageInput = Schema.Struct({
  folder: Folder,
  kind: Schema.Literals(["domain_page", "adr", "knowledge_article"]).annotate({
    description:
      "domain_page for a domain page (with its rules), adr for an ADR, knowledge_article for a non-normative knowledge article.",
  }),
  slug: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "The domain page's or knowledge article's slug, or the ADR's adrId.",
  }),
  conversation: WikiConversation,
});
const ReadVocabularyInput = Schema.Struct({
  folder: Folder,
  query: Schema.optionalKey(
    Schema.String.annotate({
      description: "Part of a domainTerm or codeTerm, case aside; every entry when left out.",
    }),
  ),
  conversation: WikiConversation,
});
const SaveVocabularyToolInput = Schema.Struct({
  folder: Folder,
  ...SaveVocabularyInput.fields,
});
const ConversationOnlyInput = Schema.Struct({ conversation: Conversation });
const QuestionsInput = Schema.Struct({
  conversation: Schema.optionalKey(Conversation),
  folder: Schema.optionalKey(Folder),
  recipientRole: Schema.optionalKey(
    Schema.String.annotate({
      description: "Optional filter to keep only questions addressed to this role (e.g. PM, PO).",
    }),
  ),
});
const AnswerQuestionInput = Schema.Struct({
  conversation: Conversation,
  question: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "The question's questionId, or `#number` from read_question_bundle.",
  }),
  choiceId: Schema.String.annotate({ description: "The id of one of the question's choices." }),
  note: Schema.optionalKey(
    Schema.String.annotate({ description: "What the stakeholder added in their own words." }),
  ),
});
const ApproveOverlayInput = Schema.Struct({
  conversation: Conversation,
  action: Schema.Literals(["approve", "reopen"]).annotate({
    description:
      "approve locks the Goal's draft spec (Overlay draft to approved); reopen unlocks an approved one (back to draft).",
  }),
});
const AccountProvider = ProviderId.annotate({
  description: "The provider: anthropic, openai, or openai-compatible.",
});
const ListAccountsInput = Schema.Struct({
  provider: Schema.optionalKey(AccountProvider),
  includeModels: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "True includes each signed-in provider's or endpoint's selectable model catalog.",
    }),
  ),
});
const SelectAccountInput = Schema.Struct({
  provider: AccountProvider,
  account: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "The account or endpoint id, else its label (case aside) when unique.",
  }),
});
const ModelSelectionTarget = Schema.Literals(["default", ...ModelRole.literals, "conversation"]);
const SetModelSelectionInput = Schema.Struct({
  target: ModelSelectionTarget.annotate({
    description:
      "Which model slot to update: default (the app's global selected model), planner, executor, verifier, skillRouter, improvement, or conversation.",
  }),
  conversation: Schema.optionalKey(Conversation),
  model: Schema.NullOr(ModelSelection).annotate({
    description:
      "Model selection ({ provider, model, reasoningEffort, account? }; account is required for openai-compatible and optional on roles/conversations for anthropic/openai to pin a profile id or label), or null (turns skillRouter off; clears a role or conversation override to follow the default model; not allowed for default).",
  }),
});
const ReadEvidenceInput = Schema.Struct({ ...readEvidence.parameters.fields, folder: Folder });
const TraceEvidenceInput = Schema.Struct({ ...traceEvidence.parameters.fields, folder: Folder });

const EngineSettingsSection = Schema.Literals(["goals", "memory", "tools", "improvements"]);
const ReadEngineSettingsInput = Schema.Struct({
  section: Schema.optionalKey(
    EngineSettingsSection.annotate({
      description:
        "One section (`goals`, `memory`, `tools`, or `improvements`); omitted returns all four.",
    }),
  ),
});
const UpdateEngineSettingsChange = Schema.Union([
  Schema.Struct({
    setting: Schema.Literal("concurrency"),
    concurrency: Schema.NullOr(KanbanConcurrency),
  }),
  Schema.Struct({
    setting: Schema.Literal("project_order"),
    project: Schema.NonEmptyString,
    before: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    setting: Schema.Literal("summary_start"),
    summaryStartPercent: SummaryStartPercent,
  }),
  Schema.Struct({
    setting: Schema.Literal("context_engine"),
    contextEngine: ContextEngineId,
  }),
  Schema.Struct({
    setting: Schema.Literal("recall"),
    crossProjectRecall: Schema.optionalKey(Schema.Boolean),
    externalAgentMemory: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    setting: Schema.Literal("embedding_mode"),
    choice: EmbeddingChoice,
  }),
  Schema.Struct({ setting: Schema.Literal("check_webgpu") }),
  Schema.Struct({
    setting: Schema.Literal("retry_model_download"),
    purpose: DownloadPurpose,
  }),
  Schema.Struct({ setting: Schema.Literal("retry_interpretation") }),
  Schema.Struct({
    setting: Schema.Literal("imports"),
    action: Schema.Literals(["run", "enable", "disable", "restart_watch", "set_interpret"]),
    interpret: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    setting: Schema.Literal("kagi"),
    enabled: Schema.Boolean,
  }),
  Schema.Struct({
    setting: Schema.Literal("image_generation"),
    enabled: Schema.Boolean,
  }),
  Schema.Struct({
    setting: Schema.Literal("cross_provider_media"),
    mode: CrossProviderMediaConsentMode,
  }),
  Schema.Struct({
    setting: Schema.Literal("improvement_scan"),
    action: Schema.Literals(["start", "stop"]),
  }),
]);
const UpdateEngineSettingsInput = Schema.Struct({ change: UpdateEngineSettingsChange });

const ListProjectsInput = Schema.Struct({
  folder: Schema.optionalKey(Folder),
  includeHidden: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "True also includes archived (hidden) projects." }),
  ),
});
const ProjectFolder = Schema.Struct({ folder: Folder });
const isProjectFolder = Schema.is(ProjectFolder);
const ReadProjectInput = Schema.Union([
  Schema.Struct({
    project: Schema.NonEmptyString.annotate({
      description: "The project's id, or its name when no other project shares it.",
    }),
  }),
  ProjectFolder,
]);
const ConfigureProjectInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("register"),
    folder: Folder,
  }),
  Schema.Struct({
    action: Schema.Literal("update"),
    project: Schema.optionalKey(Schema.NonEmptyString),
    folder: Schema.optionalKey(Folder),
    permissionMode: Schema.optionalKey(ProjectPermissionMode),
    crossRecallExcluded: Schema.optionalKey(Schema.Boolean),
    hidden: Schema.optionalKey(Schema.Boolean),
    protectedBranches: Schema.optionalKey(ProtectedBranches),
  }),
]);

const CompatibleEndpointChange = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("add_endpoint"),
    baseUrl: Schema.NonEmptyString,
    label: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("update_endpoint"),
    endpoint: Schema.NonEmptyString,
    baseUrl: Schema.NonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("rename"),
    provider: AccountProvider,
    account: Schema.NonEmptyString,
    label: Schema.NonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("remove_endpoint"),
    endpoint: Schema.NonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("discover_models"),
    endpoint: Schema.NonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("save_model"),
    endpoint: Schema.NonEmptyString,
    model: CompatibleModelInput,
  }),
  Schema.Struct({
    action: Schema.Literal("remove_model"),
    endpoint: Schema.NonEmptyString,
    modelId: Schema.NonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("test_model"),
    endpoint: Schema.NonEmptyString,
    modelId: Schema.NonEmptyString,
  }),
]);
const ConfigureCompatibleEndpointInput = Schema.Struct({ change: CompatibleEndpointChange });

const ReadGoalAgentsInput = Schema.Struct({
  conversation: Conversation,
  subagent: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        "Subagent id or unique name to read its transcript; omitted lists all subagents.",
    }),
  ),
  card: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: "Card id or `#number` to filter subagents and read its worktree folder.",
    }),
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })).annotate({
      description: "Newest transcript messages to read when `subagent` is set; 50 when left out.",
    }),
  ),
  before: Schema.optionalKey(
    Schema.String.annotate({ description: "Cursor from an earlier transcript's `older` field." }),
  ),
});

const ControlGoalSessionCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("answer_approval"),
    approvalId: Schema.NonEmptyString,
    approved: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("message_subagent"),
    subagent: Schema.NonEmptyString,
    text: Schema.NonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("enqueue_message"),
    text: Schema.NonEmptyString,
    delivery: Schema.optionalKey(UserMessageDelivery),
  }),
  Schema.Struct({ action: Schema.Literal("read_queue") }),
  Schema.Struct({
    action: Schema.Literal("remove_queued"),
    messageId: Schema.NonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("set_permission_mode"),
    permissionMode: Schema.NullOr(PermissionMode),
  }),
  Schema.Struct({ action: Schema.Literal("read_skills") }),
  Schema.Struct({
    action: Schema.Literal("set_disabled_skills"),
    disabledSkills: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("rename"),
    title: Schema.NullOr(Schema.NonEmptyString),
  }),
  Schema.Struct({ action: Schema.Literal("cancel_run") }),
  Schema.Struct({ action: Schema.Literal("compact") }),
]);
const ControlGoalSessionInput = Schema.Struct({
  conversation: Conversation,
  command: ControlGoalSessionCommand,
});

/** The tools' inputs as the SDK takes them: validated on each call, listed as JSON Schema. */
const listGoalsSchema = Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(ListGoalsInput));
const startGoalSchema = Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(StartGoalInput));
const readBoardSchema = Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(ReadBoardInput));
const waitBoardSchema = Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(WaitBoardInput));
const changeBoardSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ChangeBoardInput),
);
const answerDecisionSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(AnswerDecisionInput),
);
const findMemorySchema = Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(FindMemoryInput));
const listAccountsSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ListAccountsInput),
);
const selectAccountSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(SelectAccountInput),
);
const setModelSelectionSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(SetModelSelectionInput),
);
const readEvidenceSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ReadEvidenceInput),
);
const listWikiSchema = Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(ListWikiInput));
const readWikiPageSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ReadWikiPageInput),
);
const readVocabularySchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ReadVocabularyInput),
);
const saveVocabularySchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(SaveVocabularyToolInput),
);
const conversationOnlySchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ConversationOnlyInput),
);
const questionsSchema = Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(QuestionsInput));
const answerQuestionSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(AnswerQuestionInput),
);
const approveOverlaySchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ApproveOverlayInput),
);
const traceEvidenceSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(TraceEvidenceInput),
);
const readEngineSettingsSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ReadEngineSettingsInput),
);
const updateEngineSettingsSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(UpdateEngineSettingsInput),
);
const ManageKnowledgeJobsInput = Schema.Struct({
  folder: Schema.optionalKey(Folder),
  projectId: Schema.optionalKey(
    Schema.String.annotate({
      description: "Project id (or name/root) as list_projects names it.",
    }),
  ),
  action: Schema.optionalKey(
    Schema.Literals(["status", "start_tracking", "stop_tracking", "start_wiki", "stop_wiki"]),
  ),
  retryFailed: Schema.optionalKey(Schema.Boolean),
});
const encodeKnowledgeJobsView = Schema.encodeEffect(ProjectKnowledgeJobsView);
const manageKnowledgeJobsSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ManageKnowledgeJobsInput),
);
const listProjectsSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ListProjectsInput),
);
const readProjectSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ReadProjectInput),
);
const configureProjectSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ConfigureProjectInput),
);
const configureCompatibleEndpointSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ConfigureCompatibleEndpointInput),
);
const readGoalAgentsSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ReadGoalAgentsInput),
);
const controlGoalSessionSchema = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(ControlGoalSessionInput),
);

const instructions = `Tools of the context-agent engine on this computer: its Goals, their kanban boards, and its stored memory.
A Goal belongs to one engine conversation. Its Plan is a board of cards; when the Plan is approved the board runs as kanban and card agents work the cards in their own git worktrees.
Start with list_goals (pass your working folder); start_goal turns a conversation (or a new one in your folder) into a Goal, with stageOnly to stop at a ready Plan for review. Read one board with read_goal_board, make one change at a time with change_goal_board (a card, the Plan, or the board as a whole), wait on a board without polling with wait_goal_board (it returns when the board needs you or changes), and answer a decision the board waits for with answer_goal_decision. A change acts at once, as a person's change on the board does; the engine refuses what a card's state does not allow and answers with a reason code.
Inspect a Goal's subagents, card worktree folder and transcript with read_goal_agents; answer tool approvals, message subagents, manage the message queue, permission mode, disabled skills, title, cancel or compact with control_goal_session.
Look up what the engine remembers of the project with find_memory, read a match's whole original with read_evidence (a long one in pages; matchedSpan.start is the offset of the matching part), and follow it back to the user turn it answered, with the corrections made since, with trace_evidence.
Read the project's wiki (domain pages and rules, ADRs, glossary) with list_wiki, read_wiki_page and read_vocabulary; pass a conversation to see its Goal's Overlay on top of Base. Save a word the user confirmed with save_vocabulary.
A Goal's domain questions read with read_question_bundle (copy-paste text per role) and take an answer with answer_domain_question; read_pre_release_briefing shows what the Goal changes before it merges, and approve_wiki_overlay locks or unlocks its spec.
Read and update global engine settings with read_engine_settings and update_engine_settings, and manage registered projects and protected branches with list_projects, read_project and configure_project.
list_provider_accounts shows each provider's subscription accounts, compatible endpoints (with URL, key presence and registered models), quota, optional model catalogs and role slots (never a credential); select_provider_account switches a provider's active account or endpoint cleanly without altering role slots; set_model_selection sets or clears the default model, a conversation's model, or an individual role slot (planner, executor, verifier, skillRouter, improvement); configure_compatible_endpoint manages compatible endpoints, renames accounts/endpoints, discovers models, registers/removes models and tests models without ever taking or returning credentials.`;

const jsonText = Schema.fromJsonString(Schema.Unknown);
const encodeEmbedding = Schema.encodeEffect(EmbeddingOverview);
const encodeDownloads = Schema.encodeEffect(Schema.Array(ModelDownload));
const encodeImports = Schema.encodeEffect(ImportOverview);
const encodeScanState = Schema.encodeEffect(ScanState);

const TRANSCRIPT_TEXT_LIMIT = 16_000;
const cutTranscriptText = (text: string) =>
  text.length <= TRANSCRIPT_TEXT_LIMIT ? text : `${text.slice(0, TRANSCRIPT_TEXT_LIMIT)}\n\n…`;

const summarizeTranscriptMessage = (message: SubagentTranscript["messages"][number]) => {
  if (message.role !== "user" && message.role !== "assistant") return [];
  const texts = message.parts.flatMap((part) =>
    Match.value(part).pipe(
      Match.when({ type: "text" }, ({ content }) => [content]),
      Match.orElse(() => []),
    ),
  );
  const results = HashMap.fromIterable(
    message.parts.flatMap((part) =>
      Match.value(part).pipe(
        Match.when({ type: "tool-result" }, (result) => [
          [result.toolCallId, result.state] as const,
        ]),
        Match.orElse(() => []),
      ),
    ),
  );
  const tools = message.parts.flatMap((part) =>
    Match.value(part).pipe(
      Match.when({ type: "tool-call" }, (call) => {
        const resultState = Option.getOrUndefined(HashMap.get(results, call.id));
        const failed = call.state === "error" || resultState === "error";
        return [
          {
            id: call.id,
            name: call.name,
            state: failed ? "failed" : resultState === "complete" ? "done" : "running",
          },
        ];
      }),
      Match.orElse(() => []),
    ),
  );
  return [
    {
      id: message.id,
      role: message.role,
      text: cutTranscriptText(texts.join("\n\n")),
      tools,
    },
  ];
};

/** A role slot's own model, how it resolves its account/endpoint, and whether it follows selection. */
const roleSlot = (role: ModelRole, model: ModelSelectionType | null) => {
  const accountMode = roleSlotAccountMode(role, model);
  return {
    model,
    accountMode,
    inheritsSelectedAccount:
      accountMode === "follows_selected_model" || accountMode === "follows_provider_account",
  };
};

/** A tool's answer as JSON text; `isError` marks a refusal the caller can act on. */
const answered = <A>(value: A, isError = false) =>
  Effect.map(Schema.encodeEffect(jsonText)(value).pipe(Effect.orDie), (text): CallToolResult => ({
    content: [{ type: "text", text }],
    ...optionalProperty("isError", isError ? true : undefined),
  }));
const refused = <A>(value: A) => answered(value, true);

/** The Goal of a conversation's state: none in Chat or before one is written. */
const goalOf = ({ workflow }: RunSummary) =>
  workflow.phase === "chat" || workflow.goal === null
    ? null
    : { statement: workflow.goal.statement, status: workflow.goal.status };

/** A decision as the model reads it: what it asks under `kind`, its facts apart, no `_tag`. */
const decisionView = (decision: ShownDecision) => ({
  request: decision.request,
  card: decision.card,
  kind: decision.kind._tag,
  facts: Struct.omit(decision.kind, ["_tag"]),
  factsChanged: decision.factsChanged,
  choices: decision.choices,
});

type PendingApproval = AppApi["approvals"] extends (
  sessionId: string,
) => Effect.Effect<ReadonlyArray<infer Approval>, AppRequestFailed>
  ? Approval
  : never;

/** An ADR as the model reads it: its status a plain word under `status`, no `_tag`. */
const adrView = (adr: Adr) => ({
  ...adr,
  status: AdrStatus.match(adr.status, {
    accepted: () => "accepted",
    superseded: () => "superseded",
  }),
  supersededBy: AdrStatus.match(adr.status, {
    accepted: () => null,
    superseded: ({ supersededBy }) => supersededBy ?? null,
  }),
});

/** A call waiting for approval as the model reads it: who asks under `requester.kind`, no `_tag`. */
const approvalView = (approval: PendingApproval) => ({
  id: approval.id,
  requester: { kind: approval.requester._tag, ...Struct.omit(approval.requester, ["_tag"]) },
  toolName: approval.toolName,
  argumentsJson: approval.argumentsJson,
});

/**
 * A tagged value as its JSON reads, with its case under `key` instead of `type`. A field
 * already named `key` (CardHoldReason.Yielded's `reason`) moves to `yield<Key>` so it is kept.
 */
const caseUnder = <const K extends string>(
  key: K,
  { type, ...fields }: { readonly type: string },
) => {
  const own = Object.entries(fields);
  const renamed = own.map(([name, value]) =>
    name === key ? [`yield${key.charAt(0).toUpperCase()}${key.slice(1)}`, value] : [name, value],
  );
  return { ...Object.fromEntries(renamed), [key]: type };
};
/** A tagged value as JSON reads it, its case under `key`; it never fails for a value of its type. */
const encodedCase =
  <S extends Schema.Encoder<{ readonly type: string }>>(schema: S) =>
  <const K extends string>(key: K, value: S["Type"]) =>
    Schema.encodeEffect(schema)(value).pipe(
      Effect.orDie,
      Effect.map((encoded) => caseUnder(key, encoded)),
    );
/** A card's stop as the model reads it: `{ reason: <case>, ...fields }` (Yielded's own reason under `yieldReason`). */
const stopCaseUnder = encodedCase(CardHoldReason);
export const stopCase = (stop: CardHoldReason) => stopCaseUnder("reason", stop);
const mergeCase = encodedCase(GoalMergeState);
const verdictCase = encodedCase(VerdictFailure);

/** A card as the model reads it: why the loop stopped it as `{ reason, ...fields }`, no `_tag`. */
const optionalCardView = (card: Option.Option<ShownCard>) =>
  Option.match(card, { onNone: () => Effect.succeed(null), onSome: cardView });

const cardView = Effect.fnUntraced(function* (card: ShownCard) {
  return { ...card, stop: card.stop === null ? null : yield* stopCase(card.stop) };
});

/** The fields a card keeps in the 요약 뷰 (`view: "summary"`). */
const summaryKeys = [
  "number",
  "id",
  "title",
  "status",
  "dependsOn",
  "risk",
  "held",
  "awaitingApproval",
  "failures",
  "notBefore",
  "stop",
  "commitSha",
] as const;

/** The running part of a board as the model reads it. */
const runningView = Effect.fnUntraced(function* (
  running: NonNullable<GoalBoard["running"]>,
  goalBranch: string | null | undefined,
) {
  return {
    loopStopped: running.loopStopped,
    paused: running.paused,
    uncheckedCards: running.uncheckedCards,
    uncheckedOutcomes: running.uncheckedOutcomes,
    targetBranch: running.targetBranch,
    otherGoals: running.otherGoals.map((other) =>
      Struct.pick(other, ["conversation", "title", "statement", "waitedFor"]),
    ),
    goalInstanceId: running.goalInstanceId,
    mode: running.mode,
    ...optionalProperty("goalBranch", goalBranch),
    plannerStalled: running.plannerStalled,
    waitingOn: running.waitingOn,
    allHeld: running.allHeld,
    merge: running.merge === null ? null : yield* mergeCase("state", running.merge),
    goalCheck:
      running.goalCheck === null
        ? null
        : {
            failure: yield* verdictCase("reason", running.goalCheck.failure),
            needsUser: running.goalCheck.needsUser,
          },
  };
});

/**
 * A board as the model reads it. `goalBranch` is the running board's Goal branch when the caller
 * looked it up; a change's answer leaves it out.
 */
const boardView = Effect.fnUntraced(function* (
  board: GoalBoard,
  options: { readonly view?: "summary" | "full"; readonly goalBranch?: string | null } = {},
) {
  const cards = yield* Effect.forEach(board.cards, cardView, { concurrency: 1 });
  return {
    plan: board.plan,
    kanbanActive: board.kanbanActive,
    running: board.running === null ? null : yield* runningView(board.running, options.goalBranch),
    cards: cards.map((card) =>
      options.view === "summary" ? Struct.pick(card, summaryKeys) : card,
    ),
    decisions: board.decisions.map(decisionView),
  };
});

/** A refused change or answer: the code, and the name or the choices it was refused for. */
const refusedChange = (failure: BoardChangeRefused) =>
  refused({
    error: failure.reason,
    ...optionalProperty("card", failure.card),
    ...optionalProperty("conversation", failure.conversation),
    ...optionalProperty("decision", failure.decision),
    ...optionalProperty("choices", failure.choices),
  });

/** The bearer token a request presents, or none. */
const presentedToken = (request: Request) =>
  Option.flatMap(Option.fromNullishOr(request.headers.get("authorization")), (header) =>
    Option.fromNullishOr(/^Bearer\s+(\S+)\s*$/i.exec(header)?.[1]),
  );

/** Compares in time that does not depend on where the two first differ. */
const sameToken = (presented: string, token: string) => {
  const encoder = new TextEncoder();
  const given = encoder.encode(presented);
  const kept = encoder.encode(token);
  return (
    given.length === kept.length &&
    Arr.reduce(
      Arr.zip(Array.from(given), Array.from(kept)),
      0,
      (diff, [a, b]) => diff | (a ^ b),
    ) === 0
  );
};

const unauthorized = () =>
  Response.json(
    { error: "unauthorized" },
    { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="context-agent"' } },
  );

/**
 * The endpoint's request handler and where its token is kept. A request answers only when its
 * `Host` is a loopback name, its `Origin` (when a browser sends one) is a loopback origin, and it
 * presents the token as `Authorization: Bearer <token>`; anything else is refused before MCP reads
 * it. The token is read (or made) once, here.
 */
export const makeEngineMcpHandler = Effect.fn("EngineMcp.make")(function* (api: EngineMcpApi) {
  const storage = yield* StorageRoot;
  const token = yield* engineMcpToken(storage.path);
  const context = yield* Effect.context<
    | MemoryReads
    | WikiReads
    | FactoryUses
    | FileSystem.FileSystem
    | ChildProcessSpawner.ChildProcessSpawner
  >();
  const release = yield* api.version.pipe(
    Effect.map(({ release }) => release),
    Effect.orElseSucceed(() => "0.0.0"),
  );
  const board = goalBoard(api);

  /** A folder as the app stores project roots: resolved through its links when it exists. */
  const realFolder = Effect.fn("EngineMcp.realFolder")(function* (folder: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const absolute = path.resolve(folder);
    return yield* fileSystem.realPath(absolute).pipe(Effect.orElseSucceed(() => absolute));
  });

  /** The project a folder belongs to, or none. */
  const projectAt = Effect.fn("EngineMcp.projectAt")(function* (
    projects: ReadonlyArray<ProjectSummary>,
    folder: string,
  ) {
    return yield* projectOfFolder(projects, yield* realFolder(folder));
  });

  /** A listed Goal's ids: its Goal instance, Goal branch and whether a ready Plan waits. */
  const goalIdsOf = Effect.fn("EngineMcp.goalIdsOf")(function* (
    project: ProjectSummary,
    conversation: string,
    kanbanActive: boolean,
    state: RunSummary,
  ) {
    const owner = yield* goalOwnerOf(conversation);
    const running = kanbanActive ? (yield* board.read(conversation)).running : null;
    const goalInstanceId = running?.goalInstanceId ?? owner?.goalInstanceId ?? null;
    const goalBranch =
      goalInstanceId === null
        ? null
        : yield* goalBranchOf(project.root, goalInstanceId, running?.mode ?? null);
    return { goalInstanceId, goalBranch, stageOnly: state.workflow.stageOnly ?? false };
  });

  const noCards = {
    backlog: 0,
    ready: 0,
    in_progress: 0,
    verify: 0,
    developer_decision: 0,
    done: 0,
    blocked: 0,
  };

  /** A project's open Plans, then its conversations with a draft Goal and no Plan yet. */
  const goalsOf = (project: ProjectSummary) =>
    Effect.gen(function* () {
      const boards = yield* api.projectBoards(project.id);
      const planned = yield* Effect.forEach(
        boards,
        (listed) =>
          Effect.flatMap(api.sessionState(listed.sessionId), (state) =>
            Effect.map(goalIdsOf(project, listed.sessionId, listed.kanbanActive, state), (ids) => ({
              conversation: listed.sessionId,
              title: listed.sessionTitle,
              goal: goalOf(state),
              plan: listed.plan,
              order: listed.rank + 1,
              kanbanActive: listed.kanbanActive,
              counts: listed.counts,
              awaitingApproval: listed.awaitingApproval.map(({ cardId, title }) => ({
                card: cardId,
                title,
              })),
              ...ids,
            })),
          ),
        { concurrency: 4 },
      );
      const sessions = (yield* api.sessions(project.id)).filter(
        ({ id }) => !boards.some(({ sessionId }) => sessionId === id),
      );
      const drafts = yield* Effect.forEach(
        sessions,
        (session) =>
          Effect.flatMap(api.sessionState(session.id), (state) => {
            const goal = goalOf(state);
            const draft =
              goal !== null &&
              goal.status !== "completed" &&
              goal.status !== "failed" &&
              state.workflow.plan === null;
            return draft
              ? Effect.map(goalIdsOf(project, session.id, false, state), (ids) => [
                  {
                    conversation: session.id,
                    title: session.title ?? null,
                    goal,
                    plan: null,
                    order: null,
                    kanbanActive: false,
                    counts: noCards,
                    awaitingApproval: [],
                    ...ids,
                  },
                ])
              : Effect.succeed([]);
          }),
        { concurrency: 4 },
      );
      return [...planned, ...drafts.flat()];
    });

  const listGoals = Effect.fn("EngineMcp.listGoals")(function* ({
    folder,
  }: typeof ListGoalsInput.Type) {
    const projects = yield* api.projects;
    const chosen =
      folder === undefined
        ? Option.some(projects)
        : Option.map(yield* projectAt(projects, folder), Arr.of);
    return yield* Option.match(chosen, {
      onNone: () => refused({ error: "project_not_found", folder }),
      onSome: (listed) =>
        Effect.flatMap(
          Effect.forEach(
            listed,
            (project) =>
              Effect.map(goalsOf(project), (goals) => ({
                project: project.name,
                root: project.root,
                goals,
              })),
            { concurrency: 4 },
          ),
          (found) => answered({ projects: found }),
        ),
    });
  });

  /** A conversation's board as read_goal_board answers it, and the Goal's project. */
  const boardSnapshot = Effect.fn("EngineMcp.boardSnapshot")(function* (
    conversation: string,
    view?: "summary" | "full",
  ) {
    const [state, shown, approvals] = yield* Effect.all(
      [api.sessionState(conversation), board.read(conversation), api.approvals(conversation)],
      { concurrency: 3 },
    );
    const owner = yield* goalOwnerOf(conversation);
    const goalInstanceId =
      shown.running?.goalInstanceId ??
      (goalOf(state) === null ? null : (owner?.goalInstanceId ?? null));
    const projects = yield* api.projects;
    const root = projects.find(({ id }) => id === owner?.projectId)?.root ?? null;
    const goalBranch =
      goalInstanceId === null
        ? null
        : yield* goalBranchOf(root, goalInstanceId, shown.running?.mode ?? null);
    const answer = {
      conversation,
      goal: goalOf(state),
      goalInstanceId,
      goalBranch,
      stageOnly: state.workflow.stageOnly ?? false,
      ...(yield* boardView(shown, { goalBranch, ...optionalProperty("view", view) })),
      approvals: approvals.map(approvalView),
    };
    return { answer, projectId: owner?.projectId ?? null };
  });

  const readBoard = Effect.fn("EngineMcp.readBoard")(function* ({
    conversation,
    view,
  }: typeof ReadBoardInput.Type) {
    return yield* answered((yield* boardSnapshot(conversation, view)).answer);
  });

  /** The Goal's Overlay status, and how many page, rule and ADR entries it holds (none: null, 0). */
  const overlayOf = Effect.fn("EngineMcp.overlayOf")(function* (
    projectId: string | null,
    goalInstanceId: string | null,
  ) {
    if (projectId === null || goalInstanceId === null) return { status: null, specEntries: 0 };
    const wiki = yield* Wiki;
    const overlay = yield* wiki.findOverlay(projectId, goalInstanceId);
    const sql = yield* SqlClient.SqlClient;
    const counted = yield* SqlSchema.findOne({
      Request: Schema.Struct({ projectId: Schema.String, goalInstanceId: Schema.String }),
      Result: Schema.Struct({ entries: Schema.Finite }),
      execute: (request) => sql`
        SELECT COUNT(*) AS entries FROM wiki_overlay_entries
        WHERE project_id = ${request.projectId} AND goal_instance_id = ${request.goalInstanceId}
          AND entry IS NOT NULL AND kind <> 'glossary_term'`,
    })({ projectId, goalInstanceId });
    return {
      status: Option.getOrNull(Option.map(overlay, (found) => found.status)),
      specEntries: counted.entries,
    };
  }, Effect.orDie);

  const waitBoard = Effect.fn("EngineMcp.waitBoard")(function* ({
    conversation,
    timeoutMs,
    waitForChange,
  }: typeof WaitBoardInput.Type) {
    const events = yield* AppEvents;
    const read = Effect.gen(function* () {
      const { answer, projectId } = yield* boardSnapshot(conversation);
      return { ...answer, overlay: yield* overlayOf(projectId, answer.goalInstanceId) };
    });
    const waited = yield* waitForBoard({
      events: events.sessionStream(conversation),
      read,
      timeoutMs: timeoutMs ?? 30_000,
      waitForChange: waitForChange ?? false,
    });
    return yield* answered({
      reason: waited.reason,
      timedOut: waited.timedOut,
      ...waited.snapshot,
    });
  });

  const changeBoard = Effect.fn("EngineMcp.changeBoard")(function* ({
    conversation,
    change,
  }: typeof ChangeBoardInput.Type) {
    return yield* board.change(conversation, change).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (changed) {
          const shown = yield* boardView(changed.board);
          return yield* answered({
            changed: change.action,
            card: yield* optionalCardView(changed.card),
            now: yield* optionalCardView(changed.now),
            requested: changed.requested,
            other: Option.getOrNull(changed.other),
            board: shown,
          });
        }),
      ),
      Effect.catchTag("BoardChangeRefused", refusedChange),
    );
  });

  const answerDecision = Effect.fn("EngineMcp.answerDecision")(function* ({
    conversation,
    ...reply
  }: typeof AnswerDecisionInput.Type) {
    return yield* board.answer(conversation, reply).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (done) {
          const shown = yield* boardView(done.board);
          return yield* answered({
            answered: reply.choice.trim(),
            decision: decisionView(done.decision),
            card: yield* optionalCardView(done.card),
            now: yield* optionalCardView(done.now),
            board: shown,
          });
        }),
      ),
      Effect.catchTag("BoardChangeRefused", refusedChange),
    );
  });

  const findMemory = Effect.fn("EngineMcp.findMemory")(function* ({
    query,
    folder,
    limit,
  }: typeof FindMemoryInput.Type) {
    const project = yield* projectAt(yield* api.projects, folder);
    if (Option.isNone(project)) return yield* refused({ error: "project_not_found", folder });
    const search = yield* MemorySearch;
    // Another agent searches for the user, as the engine's own find_memory does: reranked.
    return yield* search
      .find({
        query,
        projectId: project.value.id,
        crossProject: false,
        limit: limit ?? 8,
        rerank: true,
      })
      .pipe(
        Effect.flatMap((found) => answered(found)),
        Effect.catch(() => refused({ error: "memory_search_failed" })),
      );
  });

  /**
   * A memory node's original page or its trace, read as the engine's own tools read it but only
   * in the folder's project: a node of another project is not found.
   */
  const memoryRead = <A, E>(
    id: string,
    folder: string,
    read: (projectId: string) => Effect.Effect<A | null, E, MemoryReads>,
  ) =>
    Effect.gen(function* () {
      const project = yield* projectAt(yield* api.projects, folder);
      if (Option.isNone(project)) return yield* refused({ error: "project_not_found", folder });
      return yield* read(project.value.id).pipe(
        Effect.flatMap((found) =>
          found === null ? refused({ error: "not_found", id }) : answered(found),
        ),
        Effect.catch(() => refused({ error: "memory_read_failed" })),
      );
    });

  const readMemoryEvidence = Effect.fn("EngineMcp.readEvidence")(function* ({
    id,
    offset,
    folder,
  }: typeof ReadEvidenceInput.Type) {
    return yield* memoryRead(id, folder, (projectId) =>
      readStructuredEvidence(id, offset ?? 0, projectId, false),
    );
  });

  const traceMemoryEvidence = Effect.fn("EngineMcp.traceEvidence")(function* ({
    id,
    folder,
  }: typeof TraceEvidenceInput.Type) {
    return yield* memoryRead(id, folder, (projectId) =>
      traceStructuredEvidence(id, projectId, false),
    );
  });

  /** The project a conversation belongs to and its Goal instance (null before one), or null. */
  const goalOwnerOf = Effect.fn("EngineMcp.goalOwnerOf")(function* (conversation: string) {
    const sql = yield* SqlClient.SqlClient;
    const found = yield* SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({
        project_id: Schema.String,
        goal_instance_id: Schema.NullOr(Schema.String),
      }),
      execute: (id) => sql`SELECT s.project_id, g.goal_instance_id FROM sessions s
        LEFT JOIN workflow_goal_identities g ON g.session_id = s.id
        WHERE s.id = ${id}`,
    })(conversation).pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.getOrNull(
      Option.map(found, (row) => ({
        projectId: row.project_id,
        goalInstanceId: row.goal_instance_id,
      })),
    );
  });

  /** The conversation's Goal instance when it has a Goal and is of the project; else none. */
  const goalInstanceOf = Effect.fn("EngineMcp.goalInstanceOf")(function* (
    projectId: string,
    conversation: string,
  ) {
    const state = yield* api.sessionState(conversation).pipe(Effect.option);
    if (Option.isNone(state) || goalOf(state.value) === null) return Option.none<string>();
    const sql = yield* SqlClient.SqlClient;
    const identity = SqlSchema.findOneOption({
      Request: Schema.Struct({ projectId: Schema.String, conversation: Schema.String }),
      Result: Schema.Struct({ goal_instance_id: Schema.String }),
      execute: (input) => sql`SELECT g.goal_instance_id FROM workflow_goal_identities g
        JOIN sessions s ON s.id = g.session_id
        WHERE g.session_id = ${input.conversation} AND s.project_id = ${input.projectId}`,
    });
    const found = yield* identity({ projectId, conversation }).pipe(
      Effect.orElseSucceed(() => Option.none()),
    );
    return Option.map(found, (row) => row.goal_instance_id);
  });

  /**
   * Reads the folder's project wiki: Base, with the Goal Overlay of `conversation` when that
   * conversation has a Goal with an active Overlay and belongs to the same project.
   */
  const wikiRead = (
    folder: string,
    conversation: string | undefined,
    read: (read: {
      readonly wiki: Wiki["Service"];
      readonly projectId: string;
      readonly baseRevision: number;
      /** The Goal Overlay the read applies, when the conversation's Goal has an active one. */
      readonly overlay: Option.Option<Overlay>;
    }) => Effect.Effect<CallToolResult, SqlError.SqlError | Schema.SchemaError>,
  ) =>
    Effect.gen(function* () {
      const project = yield* projectAt(yield* api.projects, folder);
      if (Option.isNone(project)) return yield* refused({ error: "project_not_found", folder });
      const projectId = project.value.id;
      const goalInstanceId =
        conversation === undefined
          ? Option.none<string>()
          : yield* goalInstanceOf(projectId, conversation);
      const wiki = yield* Wiki;
      return yield* Effect.gen(function* () {
        const overlay = yield* Option.match(goalInstanceId, {
          onNone: () => Effect.succeedNone,
          onSome: (goal) => wiki.activeOverlay(projectId, goal),
        });
        const baseRevision = yield* wiki.readBaseRevision(projectId);
        return yield* read({ wiki, projectId, baseRevision, overlay });
      }).pipe(Effect.catch(() => refused({ error: "wiki_read_failed" })));
    });

  const listWiki = Effect.fn("EngineMcp.listWiki")(function* ({
    folder,
    conversation,
  }: typeof ListWikiInput.Type) {
    return yield* wikiRead(folder, conversation, ({ wiki, projectId, baseRevision, overlay }) =>
      Effect.gen(function* () {
        const index = yield* wiki.readWikiIndex(projectId, overlay);
        const conflicts = yield* Option.match(overlay, {
          onNone: () => Effect.succeed([]),
          onSome: ({ goalInstanceId }) => wiki.detectOverlayConflicts(projectId, goalInstanceId),
        });
        const challenged = yield* wiki.listChallengedProvenance(projectId, overlay);
        return yield* answered({
          baseRevision,
          goalInstanceId: Option.getOrNull(Option.map(overlay, (active) => active.goalInstanceId)),
          overlayStatus: Option.getOrNull(Option.map(overlay, ({ status }) => status)),
          // Conflicts name their type in a plain field: the model never sees a _tag.
          conflicts: conflicts.map(({ _tag, ...fields }) => ({ conflict: _tag, ...fields })),
          domainPages: index.domainPages,
          knowledgeArticles: index.knowledgeArticles,
          adrs: index.adrs,
          vocabularyTermCount: index.vocabularyTermCount,
          challengedProvenance: challenged.map(({ nodeId }) => nodeId),
        });
      }),
    );
  });

  const readWikiPage = Effect.fn("EngineMcp.readWikiPage")(function* ({
    folder,
    kind,
    slug,
    conversation,
  }: typeof ReadWikiPageInput.Type) {
    return yield* wikiRead(folder, conversation, ({ wiki, projectId, baseRevision, overlay }) => {
      const shown = <A, B>(
        lookup: Effect.Effect<
          Option.Option<{ readonly value: A; readonly fromOverlay: boolean }>,
          SqlError.SqlError | Schema.SchemaError
        >,
        page: (value: A) => B,
      ) =>
        Effect.flatMap(lookup, (found) =>
          Option.match(found, {
            onNone: () => refused({ error: "not_found", kind, slug }),
            onSome: ({ value, fromOverlay }) =>
              answered({ kind, baseRevision, fromOverlay, page: page(value) }),
          }),
        );
      return Match.value(kind).pipe(
        Match.when("domain_page", () =>
          shown(wiki.findDomainPage(projectId, overlay, slug), (page) => page),
        ),
        Match.when("knowledge_article", () =>
          shown(wiki.findKnowledgeArticle(projectId, overlay, slug), (article) => article),
        ),
        Match.when("adr", () => shown(wiki.findAdr(projectId, overlay, slug), adrView)),
        Match.exhaustive,
      );
    });
  });

  const readVocabulary = Effect.fn("EngineMcp.readVocabulary")(function* ({
    folder,
    query,
    conversation,
  }: typeof ReadVocabularyInput.Type) {
    return yield* wikiRead(folder, conversation, ({ wiki, projectId, baseRevision, overlay }) =>
      Effect.map(wiki.readVocabularyTerms(projectId, overlay, (query ?? "").trim()), (terms) => ({
        baseRevision,
        goalInstanceId: Option.getOrNull(Option.map(overlay, (active) => active.goalInstanceId)),
        entries: terms.map(({ value, fromOverlay }) => ({ ...value, fromOverlay })),
      })).pipe(Effect.flatMap(answered)),
    );
  });

  const saveVocabulary = Effect.fn("EngineMcp.saveVocabulary")(function* ({
    folder,
    ...terms
  }: typeof SaveVocabularyToolInput.Type) {
    const project = yield* projectAt(yield* api.projects, folder);
    if (Option.isNone(project)) return yield* refused({ error: "project_not_found", folder });
    return yield* (yield* ProjectVocabularyTerms).save(project.value.id, terms).pipe(
      Effect.flatMap(answered),
      Effect.catchTag("ToolFailed", ({ code, detail }) => refused({ error: code, detail })),
    );
  });

  /**
   * Puts a conversation in Goal mode: a given one, or a new one in the folder's project. Chat
   * moves to Goal with `stageOnly`; planning only takes a given `stageOnly`; running is refused.
   */
  const startGoal = Effect.fn("EngineMcp.startGoal")(function* (input: typeof StartGoalInput.Type) {
    if (input.conversation === undefined && input.folder === undefined)
      return yield* refused({ error: "invalid_input", reason: "conversation or folder needed" });
    const sql = yield* SqlClient.SqlClient;
    const projects = yield* api.projects;
    const target = yield* Option.match(Option.fromUndefinedOr(input.conversation), {
      onSome: (conversation) =>
        SqlSchema.findOneOption({
          Request: Schema.String,
          Result: Schema.Struct({ project_id: Schema.String }),
          execute: (id) => sql`SELECT project_id FROM sessions WHERE id = ${id}`,
        })(conversation).pipe(
          Effect.orDie,
          Effect.map(
            Option.map((row) => ({ conversation, projectId: row.project_id, created: false })),
          ),
        ),
      onNone: () =>
        Effect.flatMap(projectAt(projects, input.folder ?? ""), (project) =>
          Option.match(project, {
            onNone: () => Effect.succeedNone,
            onSome: ({ id }) =>
              Effect.map(api.createSession(id, optionalProperty("title", input.title)), (session) =>
                Option.some({ conversation: session.id, projectId: id, created: true }),
              ),
          }),
        ),
    });
    if (Option.isNone(target))
      return yield* input.conversation === undefined
        ? refused({ error: "project_not_found", folder: input.folder })
        : refused({ error: "conversation_not_found", conversation: input.conversation });
    const { conversation, projectId } = target.value;
    const before = yield* api.sessionState(conversation);
    if (before.workflow.phase === "running")
      return yield* refused({ error: "goal_already_running", conversation });
    if (before.workflow.phase !== "planning" || input.stageOnly !== undefined)
      yield* api.changeWorkflow(
        conversation,
        SessionChange.cases.Move.make({
          move: "goal",
          ...optionalProperty("stageOnly", input.stageOnly),
        }),
      );
    const after = yield* api.sessionState(conversation);
    return yield* answered({
      conversation,
      projectId,
      phase: after.workflow.phase,
      stageOnly: after.workflow.stageOnly ?? false,
      goalInstanceId: Option.getOrNull(yield* goalInstanceOf(projectId, conversation)),
    });
  });

  /**
   * The project and Goal of a conversation, for the tools that act on its Goal: a conversation
   * the store does not know is conversation_not_found, one outside every listed project
   * project_not_found, one without a Goal goal_missing.
   */
  const goalOfConversation = <E, R>(
    conversation: string,
    use: (goal: {
      readonly projectId: string;
      readonly goalInstanceId: string;
    }) => Effect.Effect<CallToolResult, E, R>,
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const owner = yield* SqlSchema.findOneOption({
        Request: Schema.String,
        Result: Schema.Struct({ project_id: Schema.String }),
        execute: (id) => sql`SELECT project_id FROM sessions WHERE id = ${id}`,
      })(conversation).pipe(Effect.orDie);
      if (Option.isNone(owner))
        return yield* refused({ error: "conversation_not_found", conversation });
      const projectId = owner.value.project_id;
      const projects = yield* api.projects;
      if (!projects.some(({ id }) => id === projectId))
        return yield* refused({ error: "project_not_found", conversation });
      const goalInstanceId = yield* goalInstanceOf(projectId, conversation);
      if (Option.isNone(goalInstanceId))
        return yield* refused({ error: "goal_missing", conversation });
      // A failure the tool did not expect dies: run logs it and answers internal_error.
      return yield* Effect.orDie(use({ projectId, goalInstanceId: goalInstanceId.value }));
    });

  /** A question as the model reads it, with its effective choice and where its answer stands. */
  const questionView = (question: DomainQuestion) => ({
    ...question,
    effectiveChoiceId: question.answer?.choiceId ?? question.defaultChoiceId,
    resolution: question.answer?.resolution ?? null,
  });

  const readQuestionBundle = Effect.fn("EngineMcp.readQuestionBundle")(function* ({
    conversation,
    folder,
    recipientRole,
  }: typeof QuestionsInput.Type) {
    const matchesRole = (question: DomainQuestion) =>
      recipientRole === undefined ||
      question.recipientRole.toLowerCase() === recipientRole.trim().toLowerCase();
    if (conversation !== undefined) {
      return yield* goalOfConversation(conversation, ({ projectId, goalInstanceId }) =>
        Effect.gen(function* () {
          const store = yield* GoalQuestions;
          const questions = (yield* store.listQuestions(projectId, goalInstanceId)).filter(
            matchesRole,
          );
          return yield* answered({
            conversation,
            goalInstanceId,
            questions: questions.map(questionView),
            reconciling: questions
              .filter((question) => question.answer?.resolution === "reconciling")
              .map(({ questionId }) => questionId),
            bundles: questionBundles(questions),
            allCopyText: allCopyText(questions),
          });
        }),
      );
    }
    if (folder === undefined) {
      return yield* refused({ error: "invalid_input", reason: "conversation or folder needed" });
    }
    const project = yield* projectAt(yield* api.projects, folder);
    if (Option.isNone(project)) return yield* refused({ error: "project_not_found", folder });
    const store = yield* GoalQuestions;
    const rows = (yield* Effect.orDie(store.listProjectQuestions(project.value.id))).filter(
      ({ question }) => matchesRole(question),
    );
    const questions = rows.map(({ question }) => question);
    return yield* answered({
      projectId: project.value.id,
      questions: rows.map((entry) => ({
        ...questionView(entry.question),
        goalInstanceId: entry.goalInstanceId,
        conversation: entry.sessionId,
        sessionTitle: entry.sessionTitle,
        goalStatus: entry.goalStatus,
      })),
      reconciling: rows
        .filter(({ question }) => question.answer?.resolution === "reconciling")
        .map(({ goalInstanceId, question }) => ({
          goalInstanceId,
          questionId: question.questionId,
        })),
      bundles: questionBundles(questions),
      allCopyText: allCopyText(questions),
    });
  });

  const answerDomainQuestion = Effect.fn("EngineMcp.answerDomainQuestion")(function* ({
    conversation,
    question,
    choiceId,
    note,
  }: typeof AnswerQuestionInput.Type) {
    return yield* goalOfConversation(conversation, ({ projectId, goalInstanceId }) =>
      Effect.gen(function* () {
        const store = yield* GoalQuestions;
        const questions = yield* store.listQuestions(projectId, goalInstanceId);
        const named = question.trim();
        const number = /^#(\d+)$/.exec(named)?.[1];
        const found = questions.find((candidate) =>
          number === undefined
            ? candidate.questionId === named
            : candidate.number === Number(number),
        );
        if (found === undefined) return yield* refused({ error: "question_not_found", question });
        const actions = yield* KanbanBoardActions;
        const events = yield* AppEvents;
        return yield* actions
          .answerQuestion({
            sessionId: conversation,
            questionId: found.questionId,
            choiceId,
            ...optionalProperty("note", note),
          })
          .pipe(
            Effect.tap(() => events.publishSession(conversation, "run-state")),
            Effect.flatMap((answer) =>
              answered({ question: found.questionId, number: found.number, answer }),
            ),
            Effect.catchTags({
              QuestionAnswerRefused: ({ reason }) =>
                refused({
                  error: reason,
                  ...optionalProperty(
                    "choices",
                    reason === "choice_invalid" ? found.choices.map(({ id }) => id) : undefined,
                  ),
                }),
              QuestionNotFound: () => refused({ error: "question_not_found", question }),
            }),
          );
      }),
    );
  });

  const readPreReleaseBriefing = Effect.fn("EngineMcp.readPreReleaseBriefing")(function* ({
    conversation,
  }: typeof ConversationOnlyInput.Type) {
    return yield* goalOfConversation(conversation, ({ projectId, goalInstanceId }) =>
      Effect.flatMap(preReleaseBriefing(projectId, goalInstanceId), (briefing) => {
        const adrs = briefing.wikiDiff.adrs;
        return answered({
          ...briefing,
          wikiDiff: {
            ...briefing.wikiDiff,
            // ADR statuses read as plain words: the model never sees a _tag.
            adrs: {
              added: adrs.added.map(adrView),
              modified: adrs.modified.map(adrView),
              removed: adrs.removed.map(adrView),
              superseded: adrs.superseded.map(adrView),
            },
          },
        });
      }),
    );
  });

  const approveWikiOverlay = Effect.fn("EngineMcp.approveWikiOverlay")(function* ({
    conversation,
    action,
  }: typeof ApproveOverlayInput.Type) {
    return yield* goalOfConversation(conversation, ({ projectId, goalInstanceId }) =>
      Effect.gen(function* () {
        const wiki = yield* Wiki;
        const events = yield* AppEvents;
        const orchestrator = yield* KanbanOrchestrator;
        /** The Overlay's status after the change, with the board told and its loop woken. */
        const changed = Effect.gen(function* () {
          const overlay = yield* wiki.findOverlay(projectId, goalInstanceId);
          const status = Option.getOrNull(Option.map(overlay, (found) => found.status));
          yield* events.publishSession(conversation, "run-state");
          yield* orchestrator.poke(goalInstanceId);
          return yield* answered({ action, goalInstanceId, overlayStatus: status });
        });
        return yield* Match.value(action).pipe(
          Match.when("approve", () =>
            wiki.approveOverlay(projectId, goalInstanceId).pipe(
              Effect.andThen(changed),
              Effect.catchTags({
                OverlayNotFound: () => refused({ error: "overlay_not_found" }),
                OverlayNotActive: ({ status }) => refused({ error: "overlay_not_active", status }),
                OverlayEmpty: () => refused({ error: "spec_empty" }),
                DomainLayerImpure: ({ kind, key, field, matched }) =>
                  refused({ error: "domain_impure", kind, key, field, matched }),
              }),
            ),
          ),
          Match.when("reopen", () => Effect.andThen(wiki.reopenOverlay(goalInstanceId), changed)),
          Match.exhaustive,
        );
      }),
    );
  });

  type AccountResolutionFailure =
    | {
        readonly error: "account_ambiguous";
        readonly accounts: ReadonlyArray<{ readonly id: string; readonly label: string }>;
      }
    | { readonly error: "account_not_found"; readonly provider: ProviderId };

  const resolveAccountId = Effect.fn("EngineMcp.resolveAccountId")(function* (
    provider: ProviderId,
    account: string,
  ): Effect.fn.Return<Result.Result<string, AccountResolutionFailure>, AppRequestFailed> {
    const profiles: ReadonlyArray<{ readonly id: string; readonly label: string }> =
      provider === "openai-compatible"
        ? (yield* api.compatibleAccounts).accounts
        : (yield* api.subscriptionAccounts(provider)).profiles;
    const exact = profiles.find(({ id }) => id === account);
    if (exact !== undefined) return Result.succeed(exact.id);
    const byLabel = profiles.filter(({ label }) => label.toLowerCase() === account.toLowerCase());
    if (byLabel.length > 1) {
      return Result.fail<AccountResolutionFailure>({
        error: "account_ambiguous",
        accounts: byLabel.map(({ id, label }) => ({ id, label })),
      });
    }
    const named = byLabel[0];
    return named === undefined
      ? Result.fail<AccountResolutionFailure>({ error: "account_not_found", provider })
      : Result.succeed(named.id);
  });

  const catalogView = (target: { readonly provider: string; readonly account?: string }) =>
    api.models(target).pipe(
      Effect.map(({ models }) =>
        models.map(({ id, displayName, defaultReasoningEffort, supportedReasoningEfforts }) => ({
          id,
          displayName,
          defaultReasoningEffort,
          supportedReasoningEfforts,
        })),
      ),
      Effect.option,
    );

  const withOptionalCatalog = <A extends object, M>(
    base: A,
    models: Option.Option<ReadonlyArray<M>> | undefined,
  ) =>
    models === undefined
      ? base
      : Option.match(models, {
          onNone: () => ({ ...base, modelsUnavailable: true as const }),
          onSome: (list) => ({ ...base, models: list }),
        });

  const readCompatibleSection = Effect.fnUntraced(function* (includeModels: boolean) {
    const { accounts } = yield* api.compatibleAccounts;
    const selectedCompatibleModel =
      accounts.length === 0
        ? null
        : yield* api.models({ provider: "openai-compatible" }).pipe(
            Effect.map(({ selected }) => selected),
            Effect.orElseSucceed(() => null),
          );
    const compatibleEndpoints = yield* Effect.forEach(
      accounts,
      Effect.fnUntraced(function* (endpoint) {
        const models = includeModels
          ? yield* catalogView({ provider: "openai-compatible", account: endpoint.id })
          : undefined;
        return withOptionalCatalog(
          {
            id: endpoint.id,
            label: endpoint.label,
            selected: endpoint.selected ?? false,
            ...optionalProperty("baseUrl", endpoint.baseUrl),
            ...optionalProperty("hasApiKey", endpoint.hasApiKey),
            ...optionalProperty("registeredModels", endpoint.models),
          },
          models,
        );
      }),
      { concurrency: "unbounded" },
    );
    return { compatibleEndpoints, selectedCompatibleModel };
  });

  /**
   * Each subscription provider's accounts, compatible endpoints, quota, selected model, optional
   * model catalogs and every role slot's model/mode. Never reads a token, apiKey or credential.
   */
  const providerAccounts = Effect.fn("EngineMcp.providerAccounts")(function* (
    providerFilter: ProviderId | undefined,
    includeModels: boolean,
  ) {
    const providers: ReadonlyArray<SubscriptionAccountProvider> =
      providerFilter === undefined
        ? SubscriptionAccountProvider.literals
        : providerFilter === "openai-compatible"
          ? []
          : [providerFilter];
    const wantsCompatible = providerFilter === undefined || providerFilter === "openai-compatible";
    const providerViews = yield* Effect.forEach(
      providers,
      Effect.fnUntraced(function* (provider) {
        const [accounts, quota, selectedModel] = yield* Effect.all(
          [
            api.subscriptionAccounts(provider),
            api
              .accountQuota(provider)
              .pipe(Effect.flatMap(Schema.encodeEffect(SubscriptionQuotaReport)), Effect.option),
            api.selectedModel(provider).pipe(Effect.orElseSucceed(() => null)),
          ],
          { concurrency: "unbounded" },
        );
        const models = includeModels ? yield* catalogView({ provider }) : undefined;
        return withOptionalCatalog(
          {
            provider,
            profiles: accounts.profiles.map(({ id, label, selected }) => ({ id, label, selected })),
            ...Option.match(quota, {
              onNone: () => ({ quotaUnavailable: true }),
              onSome: (report) => ({ quota: report.accounts, quotaCheckedAt: report.checkedAt }),
            }),
            selectedModel,
          },
          models,
        );
      }),
      { concurrency: "unbounded" },
    );
    const compatibleSection = wantsCompatible
      ? yield* readCompatibleSection(includeModels)
      : undefined;
    const [kanban, skillRouter, improvement] = yield* Effect.all(
      [api.kanbanSettings, api.skillRouterSettings, api.improvementModelSettings],
      { concurrency: "unbounded" },
    );
    const summary = {
      providers: providerViews,
      roleSlots: {
        planner: roleSlot("planner", kanban.roleModels.planner),
        executor: roleSlot("executor", kanban.roleModels.executor),
        verifier: roleSlot("verifier", kanban.roleModels.verifier),
        skillRouter: roleSlot("skillRouter", skillRouter.model),
        improvement: roleSlot("improvement", improvement.model),
      },
    };
    return compatibleSection === undefined ? summary : { ...summary, ...compatibleSection };
  });

  const listProviderAccounts = Effect.fn("EngineMcp.listProviderAccounts")(function* ({
    provider,
    includeModels,
  }: typeof ListAccountsInput.Type) {
    return yield* answered(yield* providerAccounts(provider, includeModels === true));
  });

  /** Selects an account or compatible endpoint by id, else by unique case-insensitive label. */
  const selectProviderAccount = Effect.fn("EngineMcp.selectProviderAccount")(function* ({
    provider,
    account,
  }: typeof SelectAccountInput.Type) {
    const resolved = yield* resolveAccountId(provider, account);
    if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
    yield* provider === "openai-compatible"
      ? api.selectCompatibleAccount(resolved.success)
      : api.selectAccount(provider, resolved.success);
    return yield* answered(yield* providerAccounts(provider, false));
  });

  const withResolvedAccount = (chosen: ModelSelectionType, accountId: string): ModelSelectionType =>
    chosen.provider === "openai-compatible"
      ? { ...chosen, account: accountId }
      : { ...chosen, account: accountId };

  const resolveSelection = Effect.fn("EngineMcp.resolveSelection")(function* (
    chosen: ModelSelectionType | null,
  ): Effect.fn.Return<
    Result.Result<ModelSelectionType | null, AccountResolutionFailure>,
    AppRequestFailed
  > {
    if (chosen === null) return Result.succeed<ModelSelectionType | null>(null);
    if (chosen.account === undefined) return Result.succeed<ModelSelectionType | null>(chosen);
    return Result.map(yield* resolveAccountId(chosen.provider, chosen.account), (accountId) =>
      withResolvedAccount(chosen, accountId),
    );
  });

  /** Explicitly updates one model slot (global default, role slot, or conversation) without affecting others. */
  const setModelSelection = Effect.fn("EngineMcp.setModelSelection")(function* ({
    target,
    conversation,
    model,
  }: typeof SetModelSelectionInput.Type) {
    if (target === "conversation" && conversation === undefined) {
      return yield* refused({ error: "invalid_input", target });
    }
    if (
      target === "default" &&
      (model === null || (model.provider !== "openai-compatible" && model.account !== undefined))
    ) {
      return yield* refused({ error: "invalid_input", target });
    }
    const resolved = yield* resolveSelection(model);
    if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
    const selection = resolved.success;
    return yield* Match.value(target).pipe(
      Match.when("default", () =>
        selection === null
          ? refused({ error: "invalid_input", target })
          : Effect.flatMap(api.selectDefaultModel(selection), (saved) =>
              answered({ target, model: saved }),
            ),
      ),
      Match.when("conversation", () =>
        conversation === undefined
          ? refused({ error: "invalid_input", target })
          : Effect.flatMap(api.setSessionModel(conversation, selection), (saved) =>
              answered({ target, conversation, model: saved.model ?? null }),
            ),
      ),
      Match.whenOr("planner", "executor", "verifier", "skillRouter", "improvement", (role) =>
        Effect.flatMap(api.setRoleModel(role, selection), (saved) =>
          answered({ target, slot: roleSlot(role, saved) }),
        ),
      ),
      Match.exhaustive,
    );
  });

  /** Lists visible projects (and optionally hidden ones) with their kanban settings. */
  const allListedProjects = Effect.fnUntraced(function* (includeHidden: boolean) {
    const visible = yield* api.listedProjects();
    if (!includeHidden) return visible;
    const hidden = yield* api.listedProjects({ hidden: true });
    return [...visible, ...hidden];
  });

  /**
   * What a project list shows of a project: enough to tell projects apart (names repeat, roots
   * do not) and to name one to read_project. `order` is its place in the order the Goal scheduler
   * serves projects, counted from 0, and absent when the app has not placed it; `hidden` appears
   * only on an archived project.
   */
  const projectSummary = (project: ListedProject, projectOrder: ReadonlyArray<string>) => {
    const order = projectOrder.indexOf(project.id);
    return {
      id: project.id,
      name: project.name,
      root: project.root,
      ...optionalProperty("order", order === -1 ? undefined : order),
      ...optionalProperty("hidden", project.hiddenAt === null ? undefined : true),
    };
  };

  /** One project's settings and Goal order, which a project list leaves out. */
  const projectDetail = Effect.fnUntraced(function* (
    project: ListedProject,
    projectOrder: ReadonlyArray<string>,
  ) {
    const kanban = yield* api.projectKanban(project.id);
    const order = projectOrder.indexOf(project.id);
    return {
      id: project.id,
      name: project.name,
      root: project.root,
      ...optionalProperty("order", order === -1 ? undefined : order),
      permissionMode: project.permissionMode,
      crossRecallExcluded: project.crossRecallExcluded,
      hiddenAt: project.hiddenAt,
      folderMissing: project.folderMissing,
      protectedBranches: kanban.protectedBranches,
      goalOrder: kanban.goalOrder,
    };
  });

  type ProjectResolutionFailure =
    | {
        readonly error: "project_ambiguous";
        readonly projects: ReadonlyArray<{
          readonly id: string;
          readonly name: string;
          readonly root: string;
        }>;
      }
    | { readonly error: "project_not_found"; readonly project: string };

  const resolveProjectId = Effect.fnUntraced(function* (
    projects: ReadonlyArray<{ readonly id: string; readonly name: string; readonly root: string }>,
    ref: string,
  ): Effect.fn.Return<
    Result.Result<string, ProjectResolutionFailure>,
    never,
    FileSystem.FileSystem
  > {
    const exact = projects.find(({ id }) => id === ref);
    if (exact !== undefined) return Result.succeed(exact.id);
    const resolvedRoot = path.isAbsolute(ref) ? yield* realFolder(ref) : null;
    if (resolvedRoot !== null) {
      const byRoot = projects.find(({ root }) => root === resolvedRoot);
      if (byRoot !== undefined) return Result.succeed(byRoot.id);
    }
    const byName = projects.filter(({ name }) => name.toLowerCase() === ref.toLowerCase());
    if (byName.length > 1) {
      return Result.fail<ProjectResolutionFailure>({
        error: "project_ambiguous",
        projects: byName.map(({ id, name, root }) => ({ id, name, root })),
      });
    }
    const named = byName[0];
    return named === undefined
      ? Result.fail<ProjectResolutionFailure>({ error: "project_not_found", project: ref })
      : Result.succeed(named.id);
  });

  type SubagentResolutionFailure =
    | {
        readonly error: "subagent_ambiguous";
        readonly subagents: ReadonlyArray<{ readonly id: string; readonly name: string | null }>;
      }
    | { readonly error: "subagent_not_found"; readonly subagent: string };

  const resolveSubagentId = (
    statuses: ReadonlyArray<{ readonly id: string; readonly name: string | null }>,
    ref: string,
  ): Result.Result<string, SubagentResolutionFailure> => {
    const exact = statuses.find(({ id }) => id === ref);
    if (exact !== undefined) return Result.succeed(exact.id);
    const byName = statuses.filter(
      ({ name }) => name !== null && name.toLowerCase() === ref.toLowerCase(),
    );
    if (byName.length > 1) {
      return Result.fail<SubagentResolutionFailure>({
        error: "subagent_ambiguous",
        subagents: byName.map(({ id, name }) => ({ id, name })),
      });
    }
    const named = byName[0];
    return named === undefined
      ? Result.fail<SubagentResolutionFailure>({ error: "subagent_not_found", subagent: ref })
      : Result.succeed(named.id);
  };

  const readEngineSettings = Effect.fn("EngineMcp.readEngineSettings")(function* ({
    section,
  }: typeof ReadEngineSettingsInput.Type) {
    const want = (name: typeof EngineSettingsSection.Type) =>
      section === undefined || section === name;
    // Project order lives in list_projects and role slots in list_provider_accounts; this
    // answer keeps only what no other tool reads.
    const readGoals = Effect.map(api.kanbanSettings, (kanban) => ({
      concurrency: { configured: kanban.configured, effective: kanban.effective },
    }));
    const readMemory = Effect.gen(function* () {
      const [conversation, recall, embedding, downloads, interpretation, imports] =
        yield* Effect.all(
          [
            api.conversationSettings,
            api.recallSettings,
            api.embeddingSettings,
            api.modelDownloads,
            api.interpretationSettings,
            api.importSettings,
          ],
          { concurrency: "unbounded" },
        );
      return {
        ...conversation,
        recall,
        embedding: yield* encodeEmbedding(embedding).pipe(Effect.orDie),
        modelDownloads: yield* encodeDownloads(downloads).pipe(Effect.orDie),
        interpretation,
        imports: yield* encodeImports(imports).pipe(Effect.orDie),
      };
    });
    const readTools = Effect.gen(function* () {
      const [kagi, image] = yield* Effect.all([api.kagiSettings, api.imageSettings], {
        concurrency: "unbounded",
      });
      return {
        kagi,
        image: {
          enabled: image.imageGenerationEnabled,
          crossProviderMediaConsent: image.crossProviderMediaConsent,
        },
      };
    });
    const readImprovements = Effect.gen(function* () {
      const status = yield* api.improvements;
      // A report's Markdown and evidence run to tens of thousands of characters per repository,
      // so the settings answer names each report's file and items instead of carrying them.
      return {
        state: yield* encodeScanState(status.state).pipe(Effect.orDie),
        scan:
          status.scan === null
            ? null
            : {
                generatedAt: status.scan.generatedAt,
                reports: status.scan.reports.map((report) => ({
                  repository: report.repository,
                  file: report.file,
                  itemTitles: report.items.map((item) => item.title),
                })),
              },
      };
    });
    return yield* answered({
      ...optionalProperty("goals", want("goals") ? yield* readGoals : undefined),
      ...optionalProperty("memory", want("memory") ? yield* readMemory : undefined),
      ...optionalProperty("tools", want("tools") ? yield* readTools : undefined),
      ...optionalProperty(
        "improvements",
        want("improvements") ? yield* readImprovements : undefined,
      ),
    });
  });

  const updateEngineSettings = Effect.fn("EngineMcp.updateEngineSettings")(function* ({
    change,
  }: typeof UpdateEngineSettingsInput.Type) {
    return yield* Match.value(change).pipe(
      Match.when({ setting: "concurrency" }, ({ concurrency }) =>
        Effect.flatMap(
          api.setKanbanSettings(KanbanSettingsCommand.cases.SetConcurrency.make({ concurrency })),
          (saved) =>
            answered({
              setting: "concurrency",
              configured: saved.configured,
              effective: saved.effective,
            }),
        ),
      ),
      Match.when({ setting: "project_order" }, ({ project, before }) =>
        Effect.gen(function* () {
          const projects = yield* allListedProjects(true);
          const target = yield* resolveProjectId(projects, project);
          if (Result.isFailure(target)) return yield* refused(target.failure);
          const beforeId =
            before === null
              ? Result.succeed<string | null>(null)
              : yield* resolveProjectId(projects, before);
          if (Result.isFailure(beforeId)) return yield* refused(beforeId.failure);
          const saved = yield* api.setKanbanSettings(
            KanbanSettingsCommand.cases.MoveProject.make({
              projectId: target.success,
              before: beforeId.success,
            }),
          );
          return yield* answered({ setting: "project_order", projectOrder: saved.projectOrder });
        }),
      ),
      Match.when({ setting: "summary_start" }, ({ summaryStartPercent }) =>
        Effect.flatMap(api.setConversationSettings({ summaryStartPercent }), (saved) =>
          answered({ setting: "summary_start", summaryStartPercent: saved.summaryStartPercent }),
        ),
      ),
      Match.when({ setting: "context_engine" }, ({ contextEngine }) =>
        Effect.flatMap(api.setConversationSettings({ contextEngine }), (saved) =>
          answered({ setting: "context_engine", contextEngine: saved.contextEngine }),
        ),
      ),
      Match.when({ setting: "recall" }, ({ crossProjectRecall, externalAgentMemory }) =>
        Effect.flatMap(
          api.setRecallSettings({
            ...optionalProperty("crossProjectRecall", crossProjectRecall),
            ...optionalProperty("externalAgentMemory", externalAgentMemory),
          }),
          (saved) => answered({ setting: "recall", ...saved }),
        ),
      ),
      Match.when({ setting: "embedding_mode" }, ({ choice }) =>
        api.embeddingAction(EmbeddingCommand.cases.choose.make({ choice })).pipe(
          Effect.flatMap((overview) => encodeEmbedding(overview).pipe(Effect.orDie)),
          Effect.flatMap((embedding) => answered({ setting: "embedding_mode", embedding })),
        ),
      ),
      Match.when({ setting: "check_webgpu" }, () =>
        api.embeddingAction(EmbeddingCommand.cases.check.make({})).pipe(
          Effect.flatMap((overview) => encodeEmbedding(overview).pipe(Effect.orDie)),
          Effect.flatMap((embedding) => answered({ setting: "check_webgpu", embedding })),
        ),
      ),
      Match.when({ setting: "retry_model_download" }, ({ purpose }) =>
        api.retryModelDownload(purpose).pipe(
          Effect.flatMap((downloads) => encodeDownloads(downloads).pipe(Effect.orDie)),
          Effect.flatMap((modelDownloads) =>
            answered({ setting: "retry_model_download", modelDownloads }),
          ),
        ),
      ),
      Match.when({ setting: "retry_interpretation" }, () =>
        Effect.flatMap(api.retryInterpretation, (interpretation) =>
          answered({ setting: "retry_interpretation", interpretation }),
        ),
      ),
      Match.when({ setting: "imports" }, ({ action, interpret }) => {
        if (action === "set_interpret" && interpret === undefined) {
          return refused({
            error: "invalid_input",
            setting: "imports",
            reason: "interpret required",
          });
        }
        const command = Match.value(action).pipe(
          Match.when("run", () => ImportCommand.cases.run.make({})),
          Match.when("enable", () => ImportCommand.cases.enable.make({})),
          Match.when("disable", () => ImportCommand.cases.disable.make({})),
          Match.when("restart_watch", () => ImportCommand.cases.restart_watch.make({})),
          Match.when("set_interpret", () =>
            ImportCommand.cases.interpret.make({ interpret: interpret === true }),
          ),
          Match.exhaustive,
        );
        return api.importAction(command).pipe(
          Effect.flatMap((overview) => encodeImports(overview).pipe(Effect.orDie)),
          Effect.flatMap((imports) => answered({ setting: "imports", imports })),
        );
      }),
      Match.when({ setting: "kagi" }, ({ enabled }) =>
        Effect.flatMap(
          api.kagiAction(
            enabled ? KagiCommand.cases.enable.make({}) : KagiCommand.cases.disable.make({}),
          ),
          (kagi) => answered({ setting: "kagi", kagi }),
        ),
      ),
      Match.when({ setting: "image_generation" }, ({ enabled }) =>
        Effect.flatMap(
          api.imageAction(ImageSettingsCommand.cases.image_generation.make({ enabled })),
          (image) =>
            answered({
              setting: "image_generation",
              image: {
                enabled: image.imageGenerationEnabled,
                crossProviderMediaConsent: image.crossProviderMediaConsent,
              },
            }),
        ),
      ),
      Match.when({ setting: "cross_provider_media" }, ({ mode }) =>
        Effect.flatMap(
          api.imageAction(ImageSettingsCommand.cases.cross_provider_media.make({ mode })),
          (image) =>
            answered({
              setting: "cross_provider_media",
              image: {
                enabled: image.imageGenerationEnabled,
                crossProviderMediaConsent: image.crossProviderMediaConsent,
              },
            }),
        ),
      ),
      Match.when({ setting: "improvement_scan" }, ({ action }) =>
        api
          .improvementScan(
            action === "start" ? ScanCommand.cases.start.make({}) : ScanCommand.cases.stop.make({}),
          )
          .pipe(
            Effect.flatMap(({ state }) => encodeScanState(state).pipe(Effect.orDie)),
            Effect.flatMap((state) => answered({ setting: "improvement_scan", state })),
          ),
      ),
      Match.exhaustive,
    );
  });

  const manageKnowledgeJobs = Effect.fn("EngineMcp.manageKnowledgeJobs")(function* ({
    folder,
    projectId,
    action = "status",
    retryFailed,
  }: typeof ManageKnowledgeJobsInput.Type) {
    if (projectId === undefined && folder === undefined) {
      return yield* refused({ error: "invalid_input", reason: "projectId or folder needed" });
    }
    const projects = yield* allListedProjects(true);
    const targetId =
      folder !== undefined
        ? Option.match(yield* projectAt(projects, folder), {
            onNone: () =>
              Result.fail<ProjectResolutionFailure>({
                error: "project_not_found",
                project: folder,
              }),
            onSome: ({ id }) => Result.succeed(id),
          })
        : yield* resolveProjectId(projects, projectId ?? "");
    if (Result.isFailure(targetId)) return yield* refused(targetId.failure);
    const view = yield* Match.value(action).pipe(
      Match.when("status", () => api.projectKnowledgeJobs(targetId.success)),
      Match.when("start_tracking", () =>
        api.projectKnowledgeJobAction(
          targetId.success,
          ProjectKnowledgeJobCommand.cases.start_tracking.make({
            ...optionalProperty("retryFailed", retryFailed),
          }),
        ),
      ),
      Match.when("stop_tracking", () =>
        api.projectKnowledgeJobAction(
          targetId.success,
          ProjectKnowledgeJobCommand.cases.stop_tracking.make({}),
        ),
      ),
      Match.when("start_wiki", () =>
        api.projectKnowledgeJobAction(
          targetId.success,
          ProjectKnowledgeJobCommand.cases.start_wiki.make({}),
        ),
      ),
      Match.when("stop_wiki", () =>
        api.projectKnowledgeJobAction(
          targetId.success,
          ProjectKnowledgeJobCommand.cases.stop_wiki.make({}),
        ),
      ),
      Match.exhaustive,
    );
    const encoded = yield* encodeKnowledgeJobsView(view).pipe(Effect.orDie);
    return yield* answered(encoded);
  });

  const listProjects = Effect.fn("EngineMcp.listProjects")(function* ({
    folder,
    includeHidden,
  }: typeof ListProjectsInput.Type) {
    const [listedProjects, { projectOrder }] = yield* Effect.all(
      [allListedProjects(includeHidden === true), api.kanbanSettings],
      { concurrency: "unbounded" },
    );
    // Projects come in the scheduler's order; those it has not placed follow in listing order.
    const placeOf = (id: string) => {
      const place = projectOrder.indexOf(id);
      return place === -1 ? projectOrder.length : place;
    };
    const projects = listedProjects.toSorted((left, right) => placeOf(left.id) - placeOf(right.id));
    const chosen =
      folder === undefined
        ? Option.some(projects)
        : Option.flatMap(yield* projectAt(projects, folder), (matched) => {
            const found = projects.find(({ id }) => id === matched.id);
            return found === undefined ? Option.none() : Option.some([found]);
          });
    return yield* Option.match(chosen, {
      onNone: () => refused({ error: "project_not_found", folder }),
      onSome: (listed) =>
        answered({ projects: listed.map((project) => projectSummary(project, projectOrder)) }),
    });
  });

  /** The project a folder or a project reference names, among every listed project. */
  const resolveProjectTarget = Effect.fnUntraced(function* (
    projects: ReadonlyArray<ListedProject>,
    target: { readonly project: string } | { readonly folder: string },
  ) {
    if (isProjectFolder(target)) {
      return Option.match(yield* projectAt(projects, target.folder), {
        onNone: () =>
          Result.fail<ProjectResolutionFailure>({
            error: "project_not_found",
            project: target.folder,
          }),
        onSome: ({ id }) => Result.succeed(id),
      });
    }
    return yield* resolveProjectId(projects, target.project);
  });

  const readProject = Effect.fn("EngineMcp.readProject")(function* (
    input: typeof ReadProjectInput.Type,
  ) {
    const [projects, { projectOrder }] = yield* Effect.all(
      [allListedProjects(true), api.kanbanSettings],
      { concurrency: "unbounded" },
    );
    const targetId = yield* resolveProjectTarget(projects, input);
    if (Result.isFailure(targetId)) return yield* refused(targetId.failure);
    const found = projects.find(({ id }) => id === targetId.success);
    if (found === undefined) {
      return yield* refused({ error: "project_not_found", project: targetId.success });
    }
    return yield* answered({ project: yield* projectDetail(found, projectOrder) });
  });

  const configureProject = Effect.fn("EngineMcp.configureProject")(function* (
    input: typeof ConfigureProjectInput.Type,
  ) {
    return yield* Match.value(input).pipe(
      Match.when({ action: "register" }, ({ folder }) =>
        Effect.gen(function* () {
          const added = yield* api.addProject(yield* realFolder(folder));
          const listed = yield* allListedProjects(true);
          const found = listed.find(({ id }) => id === added.id);
          const { projectOrder } = yield* api.kanbanSettings;
          return yield* answered({
            action: "register",
            project: found === undefined ? added : yield* projectDetail(found, projectOrder),
          });
        }),
      ),
      Match.when(
        { action: "update" },
        ({ project, folder, permissionMode, crossRecallExcluded, hidden, protectedBranches }) =>
          Effect.gen(function* () {
            if (project === undefined && folder === undefined) {
              return yield* refused({ error: "invalid_input", reason: "project or folder needed" });
            }
            const projects = yield* allListedProjects(true);
            const targetId = yield* resolveProjectTarget(
              projects,
              folder !== undefined ? { folder } : { project: project ?? "" },
            );
            if (Result.isFailure(targetId)) return yield* refused(targetId.failure);
            const patch = {
              ...optionalProperty("permissionMode", permissionMode),
              ...optionalProperty("crossRecallExcluded", crossRecallExcluded),
              ...optionalProperty("hidden", hidden),
            };
            if (Object.keys(patch).length > 0) {
              yield* api.updateProject(targetId.success, patch);
            }
            if (protectedBranches !== undefined) {
              yield* api.setProtectedBranches(targetId.success, protectedBranches);
            }
            const refreshed = yield* allListedProjects(true);
            const found = refreshed.find(({ id }) => id === targetId.success);
            if (found === undefined) {
              return yield* refused({ error: "project_not_found", project: targetId.success });
            }
            const { projectOrder } = yield* api.kanbanSettings;
            return yield* answered({
              action: "update",
              project: yield* projectDetail(found, projectOrder),
            });
          }),
      ),
      Match.exhaustive,
    );
  });

  const configureCompatibleEndpoint = Effect.fn("EngineMcp.configureCompatibleEndpoint")(
    function* ({ change }: typeof ConfigureCompatibleEndpointInput.Type) {
      return yield* Match.value(change).pipe(
        Match.when({ action: "add_endpoint" }, ({ baseUrl, label }) =>
          Effect.flatMap(
            api.createCompatibleEndpoint({ baseUrl, ...optionalProperty("label", label) }),
            () =>
              Effect.flatMap(providerAccounts("openai-compatible", false), (view) =>
                answered(view),
              ),
          ),
        ),
        Match.when({ action: "update_endpoint" }, ({ endpoint, baseUrl }) =>
          Effect.gen(function* () {
            const resolved = yield* resolveAccountId("openai-compatible", endpoint);
            if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
            yield* api.connectCompatibleEndpoint(resolved.success, baseUrl);
            return yield* answered(yield* providerAccounts("openai-compatible", false));
          }),
        ),
        Match.when({ action: "rename" }, ({ provider, account, label }) =>
          Effect.gen(function* () {
            const resolved = yield* resolveAccountId(provider, account);
            if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
            yield* api.renameAccount(provider, resolved.success, label);
            return yield* answered(yield* providerAccounts(provider, false));
          }),
        ),
        Match.when({ action: "remove_endpoint" }, ({ endpoint }) =>
          Effect.gen(function* () {
            const resolved = yield* resolveAccountId("openai-compatible", endpoint);
            if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
            yield* api.removeCompatibleEndpoint(resolved.success);
            return yield* answered(yield* providerAccounts("openai-compatible", false));
          }),
        ),
        Match.when({ action: "discover_models" }, ({ endpoint }) =>
          Effect.gen(function* () {
            const resolved = yield* resolveAccountId("openai-compatible", endpoint);
            if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
            const { models } = yield* api.discoverCompatibleModels(resolved.success);
            return yield* answered({ endpointId: resolved.success, models });
          }),
        ),
        Match.when({ action: "save_model" }, ({ endpoint, model }) =>
          Effect.gen(function* () {
            const resolved = yield* resolveAccountId("openai-compatible", endpoint);
            if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
            yield* api.saveCompatibleModel(resolved.success, model);
            return yield* answered(yield* providerAccounts("openai-compatible", true));
          }),
        ),
        Match.when({ action: "remove_model" }, ({ endpoint, modelId }) =>
          Effect.gen(function* () {
            const resolved = yield* resolveAccountId("openai-compatible", endpoint);
            if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
            yield* api.removeCompatibleModel(resolved.success, modelId);
            return yield* answered(yield* providerAccounts("openai-compatible", true));
          }),
        ),
        Match.when({ action: "test_model" }, ({ endpoint, modelId }) =>
          Effect.gen(function* () {
            const resolved = yield* resolveAccountId("openai-compatible", endpoint);
            if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
            const result = yield* api.testCompatibleModel(resolved.success, modelId);
            return yield* answered({ endpointId: resolved.success, modelId, ok: result.ok });
          }),
        ),
        Match.exhaustive,
      );
    },
  );

  const readGoalAgents = Effect.fn("EngineMcp.readGoalAgents")(function* ({
    conversation,
    subagent,
    card,
    limit,
    before,
  }: typeof ReadGoalAgentsInput.Type) {
    const statuses = yield* api.subagentStatuses(conversation);
    if (subagent !== undefined) {
      const resolved = resolveSubagentId(statuses, subagent);
      if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
      const page = yield* api.subagentTranscript(conversation, resolved.success, {
        limit: limit ?? 50,
        ...optionalProperty("before", before),
      });
      const cardId = page.subagent.board?.cardId ?? null;
      const cardFolder = cardId === null ? null : yield* api.cardFolder(conversation, cardId);
      return yield* answered({
        conversation,
        subagent: page.subagent,
        messages: page.messages.flatMap(summarizeTranscriptMessage),
        older: page.older,
        activeRun: page.activeRun?.runId ?? null,
        ...optionalProperty("cardFolder", cardId === null ? undefined : cardFolder),
      });
    }
    if (card !== undefined) {
      const current = yield* board.read(conversation);
      const named = card.trim();
      const number = /^#(\d+)$/.exec(named)?.[1];
      const matched = current.cards.find((candidate) =>
        number === undefined ? candidate.id === named : candidate.number === Number(number),
      );
      if (matched === undefined) return yield* refused({ error: "card_not_found", card });
      const cardFolder = yield* api.cardFolder(conversation, matched.id);
      return yield* answered({
        conversation,
        card: matched.id,
        cardFolder,
        agents: statuses.filter((agent) => agent.board?.cardId === matched.id),
      });
    }
    return yield* answered({ conversation, agents: statuses });
  });

  const controlGoalSession = Effect.fn("EngineMcp.controlGoalSession")(function* ({
    conversation,
    command,
  }: typeof ControlGoalSessionInput.Type) {
    return yield* Match.value(command).pipe(
      Match.when({ action: "answer_approval" }, ({ approvalId, approved }) =>
        Effect.gen(function* () {
          yield* api.answerApproval(conversation, approvalId, approved);
          const approvals = yield* api.approvals(conversation);
          return yield* answered({
            conversation,
            approvalId,
            approved,
            approvals: approvals.map(approvalView),
          });
        }),
      ),
      Match.when({ action: "message_subagent" }, ({ subagent, text }) =>
        Effect.gen(function* () {
          const statuses = yield* api.subagentStatuses(conversation);
          const resolved = resolveSubagentId(statuses, subagent);
          if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
          const sent = yield* api.messageSubagent(conversation, resolved.success, text);
          const outcome = Match.value(sent).pipe(
            Match.tag("Queued", ({ message }) => ({
              delivery: "queued",
              messageId: message.id,
            })),
            Match.tag("CardReopened", ({ cardId, cardStatus }) => ({
              delivery: "card_reopened",
              cardId,
              cardStatus,
            })),
            Match.tag("SentToPlanner", ({ cardId, message }) => ({
              delivery: "sent_to_planner",
              cardId,
              messageId: message.id,
            })),
            Match.exhaustive,
          );
          return yield* answered({ conversation, subagentId: resolved.success, ...outcome });
        }),
      ),
      Match.when({ action: "enqueue_message" }, ({ text, delivery }) => {
        const chosen = delivery ?? "wake";
        return Effect.flatMap(
          api.enqueue(conversation, { text, attachmentIds: [], delivery: chosen }),
          ({ id }) => answered({ conversation, messageId: id, delivery: chosen }),
        );
      }),
      Match.when({ action: "read_queue" }, () =>
        Effect.flatMap(api.queue(conversation), ({ items }) =>
          answered({
            conversation,
            items: items.map(({ id, state }) => ({
              id,
              status: state._tag,
              runId: state.runId ?? null,
            })),
          }),
        ),
      ),
      Match.when({ action: "remove_queued" }, ({ messageId }) =>
        Effect.flatMap(api.removeQueued(conversation, messageId), () =>
          answered({ conversation, removed: messageId }),
        ),
      ),
      Match.when({ action: "set_permission_mode" }, ({ permissionMode }) =>
        Effect.flatMap(api.setSessionPermissionMode(conversation, permissionMode), (saved) =>
          answered({ conversation, permissionMode: saved.permissionMode }),
        ),
      ),
      Match.when({ action: "read_skills" }, () =>
        Effect.flatMap(api.sessionSkills(conversation), ({ skills }) =>
          answered({ conversation, skills: skills.map(({ name }) => name) }),
        ),
      ),
      Match.when({ action: "set_disabled_skills" }, ({ disabledSkills }) =>
        Effect.flatMap(api.setDisabledSkills(conversation, disabledSkills), (saved) =>
          answered({ conversation, disabledSkills: saved.names }),
        ),
      ),
      Match.when({ action: "rename" }, ({ title }) =>
        Effect.flatMap(api.renameSession(conversation, title), (saved) =>
          answered({ conversation, title: saved.title ?? null }),
        ),
      ),
      Match.when({ action: "cancel_run" }, () =>
        Effect.flatMap(api.cancel(conversation), () => answered({ conversation, cancelled: true })),
      ),
      Match.when({ action: "compact" }, () =>
        Effect.flatMap(api.compact(conversation), (result) =>
          answered({ conversation, ...result }),
        ),
      ),
      Match.exhaustive,
    );
  });

  /**
   * Runs a tool in the app's services. The app's refusal (or an app that did not answer) is the
   * tool's answer with its code; a failure the tool did not expect is logged and answered without
   * its details.
   */
  const run = (
    tool: Effect.Effect<
      CallToolResult,
      AppRequestFailed,
      | MemoryReads
      | WikiReads
      | FactoryUses
      | FileSystem.FileSystem
      | ChildProcessSpawner.ChildProcessSpawner
    >,
    signal?: AbortSignal,
  ) =>
    Effect.runPromiseWith(context)(
      tool.pipe(
        Effect.catchTag("AppRequestFailed", ({ code, refusalReason }) =>
          refused({ error: code, ...optionalProperty("reason", refusalReason) }),
        ),
        Effect.catchCause((cause) =>
          Effect.andThen(
            Effect.logError("engine MCP tool failed", Cause.pretty(cause)),
            refused({ error: "internal_error" }),
          ),
        ),
      ),
      optionalProperty("signal", signal),
    );

  const serverFor = () => {
    const server = new McpServer({ name: "context-agent", version: release }, { instructions });
    server.registerTool(
      "list_goals",
      {
        description:
          "List the Goals of the engine project a folder belongs to: each conversation with an open Plan, its Goal statement and status, the Plan's status, its place in the project's Goal order (`order`, from 1: boards take free slots in this order), how many cards stand in each column (backlog, ready, in_progress, verify, developer_decision, done, blocked), whether the board runs as kanban, and the cards waiting for approval. A conversation with a draft Goal (not completed or failed) and no Plan yet is listed too, with `plan` and `order` null, `kanbanActive` false, every count 0 and `awaitingApproval` empty. Every item names its `goalInstanceId` (null before one), `goalBranch` (`ctx/goal/<goalInstanceId>` when the board runs in worktree mode or the branch exists, else null) and `stageOnly` (a ready Plan waits for review). Without `folder`, every project. Pass a Goal's `conversation` to read_goal_board, change_goal_board and answer_goal_decision.",
        inputSchema: listGoalsSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(listGoals(input)),
    );
    server.registerTool(
      "start_goal",
      {
        description:
          "Start a Goal in a conversation: name one with `conversation`, or pass your working `folder` (and an optional `title`) to make a new conversation in its project. A Chat conversation moves to Goal planning; `stageOnly` true makes a ready Plan wait for review (change_goal_board start runs it) even when the permission mode approves it. A conversation already planning only takes a given `stageOnly`; omitted keeps its value. Answers `{ conversation, projectId, phase, stageOnly, goalInstanceId }` (goalInstanceId null until the Goal is written), or `{ error }`: invalid_input (neither conversation nor folder), project_not_found, conversation_not_found, goal_already_running.",
        inputSchema: startGoalSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (input) => run(startGoal(input)),
    );
    server.registerTool(
      "read_goal_board",
      {
        description:
          "Read one conversation's Goal and its board: the Plan's version and status, whether it runs as kanban, its cards in order, and the decisions it waits on a person for. Each card has `number` (its place from 1), `id`, `title`, `description`, `status` (its column), `dependsOn` (card ids), `acceptanceCriteria`, optional `boundaries`, `risk`, `requiredEvidence` and `developerDecision`, `held` (kept in backlog until released), `awaitingApproval` (added by the Goal's planner while the board runs; it waits for approval), `failures` (failures in a row), `notBefore` (clock milliseconds before which it is not run again, or null), `stop` (why the loop stopped or delayed it, `{ reason, ...fields }`, or null; a Yielded stop keeps its own reason as `yieldReason: { type: MissingPrerequisite|TooLarge|RuleUnclear, note }`) and `commitSha` (the Goal branch commit its work landed as, or null). `view` summary keeps on each card only number, id, title, status, dependsOn, risk, held, awaitingApproval, failures, notBefore, stop and commitSha. The answer names the Goal's `goalInstanceId` (null before a Goal), its `goalBranch` (`ctx/goal/<goalInstanceId>` when the board runs in worktree mode or the branch exists, else null) and `stageOnly` (a ready Plan waits for review). `running` (null unless the board runs as kanban) says whether its loop stopped (`loopStopped`), whether the Goal is paused, which cards ended verification without a verdict (`uncheckedCards`), which outcomes ended without a verdict (`uncheckedOutcomes`), its `targetBranch`, the project's other kanban Goals (`otherGoals`, each with `waitedFor`), its `goalInstanceId`, `mode` (worktree or sequential), `goalBranch`, `plannerStalled`, `waitingOn` (Goal instances not merged yet), `allHeld` (every card left waits for a person's hold), `merge` (`{ state, ...fields }` or null) and `goalCheck` (`{ failure: { reason, ...fields }, needsUser }` or null). Each decision has `request`, `card` (null for the whole Goal), `kind`, `facts`, `factsChanged` and the `choices` it takes. `approvals` lists the conversation's tool calls waiting for the user's approval (`id`, `requester`, `toolName`, `argumentsJson`): `requester` is `{ kind: \"subagent\", subagentId, name }` (name may be null) or `{ kind: \"external_agent\", agent }`.",
        inputSchema: readBoardSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(readBoard(input)),
    );
    server.registerTool(
      "wait_goal_board",
      {
        description:
          "Wait until one conversation's Goal board needs you, instead of polling read_goal_board. Answers read_goal_board's full answer plus `overlay` (`{ status, specEntries }`: the Goal's Overlay status, null without one, and its page, rule and ADR entries), with `reason` and `timedOut`. `reason` is the first that holds, in this order: decision (an open decision), approval (a tool call or card waiting for approval, or a draft Overlay with a page, rule or ADR to approve), all_held (every card left is held), loop_stopped, planner_stalled, blocked (the running board has no card working, runnable or delayed, and a blocked card), staged (stageOnly and a ready Plan not running yet), merged, completed, closed. With `waitForChange` false (the default) it answers at once when a reason holds, else when one comes. With `waitForChange` true it answers when the board changed since the call (its reason, or `changed`). After `timeoutMs` (default 30000, 100 to 120000) it answers `reason: \"timeout\", timedOut: true` with the board as it stands.",
        inputSchema: waitBoardSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input, extra) => run(waitBoard(input), extra.mcpReq.signal),
    );
    server.registerTool(
      "change_goal_board",
      {
        description: `Make one change to a conversation's Goal board, as a person does on the board. The engine decides where a card lands and refuses what its state does not allow. Name a card by its id (stable) or \`#number\` from read_goal_board, and another conversation's Goal by its conversation id from list_goals (a unique start of 4 characters or more is enough). change.action:
Cards:
- add: a new card at the end of the Plan: \`title\`, optional \`description\`, \`acceptanceCriteria\`, \`dependsOn\` (cards), \`boundaries\`, \`risk\` (low, medium, high), \`requiredEvidence\`, \`developerDecision\`.
- edit: change \`card\`'s fields; give only the ones to change (the same fields as add; null clears boundaries, risk, requiredEvidence or developerDecision). A card an agent is working on gets a change request the Goal's planner settles (\`requested\`: true).
- move: put \`card\` in the place of \`to\`, a card of the same column.
- hold: keep a backlog or ready card from running until it is released. release: let a held card follow its dependencies again. Both work on a draft or ready Plan before the board runs as kanban.
- requeue: put a card back on the queue: a card whose open decision is RetryExhausted gets the answer requeue; a card with another kind of open decision is refused (decision_pending); else a blocked card goes back to ready. When the loop had stopped (\`running.loopStopped\`) it runs again.
- approve: let a card the planner added while the board runs, waiting for approval, run.
- cancel: take a card off the Plan. A card an agent is working on gets a cancel request (\`requested\`: true).
- transfer: move a backlog, ready or blocked \`card\` to the end of \`to\`'s Plan, another conversation of the same project. It keeps its contract and loses its dependencies.
The Plan and its board:
- close: end the Plan without completing it; cards not done stay blocked.
- start: approve a ready Plan and run it as a kanban board (as Move run; clears stageOnly), or run an executing Plan without a board as a kanban board. When the loop had stopped it runs again.
- pause / resume: pause the Goal (no new card starts; running ones finish) / resume it.
- restart: run the board's loop again after it stopped (\`running.loopStopped\`).
- recheck: check again the card checks, outcomes and Goal-level check that ended without a verdict (\`running.uncheckedCards\`, \`running.uncheckedOutcomes\`, \`running.goalCheck\`).
- retarget: make the branch checked out in the project now the Goal's target branch; only before any card branch exists.
- wait / unwait: this Goal starts no card until \`goal\`'s Goal (one of \`running.otherGoals\`) merges / stops waiting for it.
- order: put this Goal in front of \`before\`'s Goal in the project's Goal order, or last with \`before\`: null.
requeue (of a blocked card), approve, restart, retarget, wait and unwait need a board that runs as kanban; hold and release need it once the Plan executes. Answers the card before and after the change, the other Goal it named and the board after it, or \`{ error }\` with the refusal code (for example not_kanban, card_not_found, conversation_not_found, card_not_blocked, decision_pending, reorder_across_columns, plan_version_conflict, plan_not_executing, transfer_target_invalid, cards_started).`,
        inputSchema: changeBoardSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      (input) => run(changeBoard(input)),
    );
    server.registerTool(
      "answer_goal_decision",
      {
        description: `Answer a decision a conversation's Goal board waits on a person for, as a person does on the board; the engine moves the card as the answer says. Name the decision by its \`request\` id from read_goal_board's \`decisions\`, by its card (\`#number\` or id), or \`goal\` for a decision about the whole Goal. \`choice\` is one of the decision's \`choices\`:
- IntegrationConflict (the card's work conflicts with the Goal branch): resolved (a person resolved it in the card's folder; verify again), rework, stop.
- ImpactUnclear (a Goal change may affect the card): continue, replace, stop.
- RetryExhausted (every attempt failed): requeue, stop.
- ProtectedBranchMerge (the Goal would merge into a protected branch): create_pr (only when evidenceNodesById), manual_merge.
- MergeConflict (the target branch conflicts with the Goal branch): resolved, stop.
- FileOverlap (another Goal changed the same files and has not merged): wait, proceed.
- SpecCheckRejected (a decision about the whole Goal: the Goal branch's spec check, the interface review or the behavioral specs, rejected it twice in a row; the decision shows the spec summary, the extracted signature and the rejection reason): redesign (rework the Goal's code to meet the spec), update_wiki (change the wiki spec, then check again). No answer skips the check.
- PreReleaseReview (a decision about the whole Goal: it passed its checks and stops before merging so a person reviews the pre-release briefing): merge (unprotected target only), create_pr (protected target, only when evidenceNodesById), manual_merge (protected target), rework.
Answer only what the user decided. Answers the decision, the card before and after, and the board, or \`{ error }\`: decision_not_found, choice_invalid (with the \`choices\` it takes), facts_changed (read the board again and ask anew), answer_conflict, request_closed, goal_superseded.`,
        inputSchema: answerDecisionSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      (input) => run(answerDecision(input)),
    );
    server.registerTool(
      "find_memory",
      {
        description: `Search what the engine remembers of a project (earlier conversations, decisions, facts) for a query. Read-only; only that project's memory. Answers matches with their node ids, a snippet of each and where they came from; read a whole original with read_evidence. ${findMemoryUse}`,
        inputSchema: findMemorySchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(findMemory(input)),
    );
    server.registerTool(
      readEvidence.name,
      {
        description: `${readEvidence.description} Only nodes of the folder's project; another project's node is not_found.`,
        inputSchema: readEvidenceSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(readMemoryEvidence(input)),
    );
    server.registerTool(
      traceEvidence.name,
      {
        description: `${traceEvidence.description} Only nodes of the folder's project; another project's node is not_found.`,
        inputSchema: traceEvidenceSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(traceMemoryEvidence(input)),
    );
    server.registerTool(
      "list_wiki",
      {
        description:
          "List the wiki of the engine project a folder belongs to: its base revision, the domain pages (slug, title, `ruleCount`), non-normative knowledge articles (slug, title, summary), the ADRs (adrId, title, status), `vocabularyTermCount`, and any memory nodeIds cited by provenance that have recorded corrections/retractions (`challengedProvenance`). Read-only; only that project's wiki. With `conversation`, the view of that conversation's Goal: Base with the Goal's Overlay, `fromOverlay` marking what the Overlay changed; without it, or for a conversation of another project or without a Goal, Base alone. Answers `{ error: project_not_found }` when the folder is in no project. Read one page with read_wiki_page.",
        inputSchema: listWikiSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(listWiki(input)),
    );
    server.registerTool(
      "read_wiki_page",
      {
        description:
          "Read one wiki page of the folder's project: `kind` domain_page with the page's `slug` (its body and rules), `kind` knowledge_article with the article's `slug` (non-normative background knowledge), or `kind` adr with the ADR's adrId as `slug`. Read-only. `conversation` shows its Goal's Overlay on top of Base as list_wiki does; `fromOverlay` marks a page the Overlay changed. Answers `{ error }`: project_not_found, not_found.",
        inputSchema: readWikiPageSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(readWikiPage(input)),
    );
    server.registerTool(
      "read_vocabulary",
      {
        description:
          "Read the folder's project vocabularyTerms: each Korean domainTerm with its English codeTerm, meaning, forbiddenSynonyms and provenance. `query` keeps the entries whose domainTerm or codeTerm contains it, case aside. Read-only. `conversation` shows its Goal's Overlay on top of Base as list_wiki does; `fromOverlay` marks an entry the Overlay changed. Answers `{ error: project_not_found }` when the folder is in no project.",
        inputSchema: readVocabularySchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(readVocabulary(input)),
    );
    server.registerTool(
      saveVocabularySpec.name,
      {
        description: saveVocabularySpec.description,
        inputSchema: saveVocabularySchema,
        // It also removes words.
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      (input) => run(saveVocabulary(input)),
    );
    server.registerTool(
      "read_question_bundle",
      {
        description:
          "Read domain questions for a conversation's Goal (`conversation`) or across every Goal of a project (`folder`), optionally filtered by `recipientRole` (e.g. PM, PO). Each question has `number` (from 1), questionId, recipientRole, origin, question, context, choices (id, label, experience, buildCost), defaultChoiceId and defaultRationale, `answer` (null until answered; choiceId, note, resolution, suggestedGoal), `effectiveChoiceId` (what the work follows now) and `resolution`. `reconciling` lists the questions whose answer waits for the planner to reconcile the cards. `bundles` gives one copy-paste text per recipient role (`copyText`) and `allCopyText` all of them. Read-only. Answers `{ error }`: invalid_input, conversation_not_found, project_not_found, goal_missing.",
        inputSchema: questionsSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(readQuestionBundle(input)),
    );
    server.registerTool(
      "answer_domain_question",
      {
        description:
          "Record a stakeholder's answer to a Goal question, as the user relays it. Name the question by its questionId or `#number` from read_question_bundle; `choiceId` is one of its choices' ids, `note` what they added. The same choice as the one the work follows only updates the note (confirmed_default). Before the merge a different choice applies at once while no affected card started (applied_pre_merge); otherwise the affected cards stop and wait, without a failure, until the planner reconciles them (reconciling). After the merge it is kept unapplied with a suggested follow-up Goal (unapplied_post_merge); merged work is not reopened. Answer only what the stakeholder decided. Answers the stored answer, or `{ error }`: conversation_not_found, project_not_found, goal_missing, question_not_found, choice_invalid (with the `choices` it takes).",
        inputSchema: answerQuestionSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (input) => run(answerDomainQuestion(input)),
    );
    server.registerTool(
      "read_pre_release_briefing",
      {
        description:
          "Read a conversation's Goal pre-release briefing, what a person reviews before the Goal merges: `overlayStatus`, `wikiDiff` (the Overlay against Base: domain pages, rules, ADRs and glossary added, modified and removed, with a Korean `summaryMarkdown`), `questions` (implementedDefaults: unanswered ones built with their default; answered; reconcilingCount), `assumptions` (agent assumptions) and `canRelease` (the spec is not a draft and no answer waits to be reconciled). Never a code diff. Read-only. Answers `{ error }`: conversation_not_found, project_not_found, goal_missing.",
        inputSchema: conversationOnlySchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(readPreReleaseBriefing(input)),
    );
    server.registerTool(
      "approve_wiki_overlay",
      {
        description:
          "Lock or unlock a conversation's Goal spec (its wiki Overlay), as the user decides. `action` approve turns a draft Overlay with at least one page, rule or ADR and no file paths in its domain layer into approved; an approved one stays approved. reopen turns an approved Overlay back into draft for edits. Answers `{ action, goalInstanceId, overlayStatus }`, or `{ error }`: conversation_not_found, project_not_found, goal_missing, overlay_not_active (with its `status`), spec_empty, domain_impure.",
        inputSchema: approveOverlaySchema,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (input) => run(approveWikiOverlay(input)),
    );
    server.registerTool(
      "list_provider_accounts",
      {
        description:
          "List subscription accounts (anthropic, openai), compatible endpoints (openai-compatible), quota, selected models, and each role slot (planner, executor, verifier, skillRouter, improvement) with its `accountMode` (`off`, `follows_selected_model`, `follows_provider_account`, `pinned_account`, `compatible_endpoint`) and `inheritsSelectedAccount`. Pass `provider` to filter to one provider; pass `includeModels: true` to include each signed-in provider's or endpoint's selectable model catalog. Never a token, apiKey, or credential. Read-only.",
        inputSchema: listAccountsSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(listProviderAccounts(input)),
    );
    server.registerTool(
      "select_provider_account",
      {
        description:
          "Switch the active profile or endpoint of one provider (`anthropic`, `openai`, or `openai-compatible`), without altering any role slot's model or pin: `account` is its id, else its label (case aside). Answers list_provider_accounts for that provider, or `{ error }`: account_ambiguous, account_not_found, or the app's refusal code.",
        inputSchema: selectAccountSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (input) => run(selectProviderAccount(input)),
    );
    server.registerTool(
      "set_model_selection",
      {
        description:
          "Explicitly set or clear one model slot without affecting other roles or SQLite directly: `target` is `default`, `planner`, `executor`, `verifier`, `skillRouter`, `improvement`, or `conversation` (requires `conversation`). Pass `model: { provider, model, reasoningEffort, account? }` (`account` accepts an id or unique label, is required for openai-compatible, and disallowed on `default` for subscription providers — use select_provider_account for subscription switching), or `null` on a role/conversation (turns skillRouter off; resets other roles/conversations to follow the default model).",
        inputSchema: setModelSelectionSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (input) => run(setModelSelection(input)),
    );
    server.registerTool(
      "read_engine_settings",
      {
        description:
          "Read the engine's global settings across `goals` (concurrency), `memory` (contextEngine, summaryStartPercent, recall, embedding, modelDownloads, interpretation, imports), `tools` (kagi status without key, image settings), and `improvements` (scan state, and the last scan's reports as repository, report `file` and item titles; read the file for a report's full text). Project order is in list_projects and role slots in list_provider_accounts. Pass `section` to read just one section. Read-only; never returns secrets.",
        inputSchema: readEngineSettingsSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(readEngineSettings(input)),
    );
    server.registerTool(
      "update_engine_settings",
      {
        description:
          "Update one global engine setting without editing SQLite or config files. `change.setting`: `concurrency` (`concurrency`: 1..32 or null), `project_order` (`project`, `before`: id/root/unique name or null), `context_engine` (`contextEngine`: `summary` keeps a running summary of what long conversations leave out, `memory` asks no model and leaves it to the memory search), `summary_start` (`summaryStartPercent`: 0..50), `recall` (`crossProjectRecall?`, `externalAgentMemory?`), `embedding_mode` (`choice`: auto/cpu/gpu), `check_webgpu`, `retry_model_download` (`purpose`: embedding/rerank/gpu-check), `retry_interpretation`, `imports` (`action`: run/enable/disable/restart_watch/set_interpret, `interpret?`), `kagi` (`enabled`, never accepts a key), `image_generation` (`enabled`), `cross_provider_media` (`mode`: disabled/ask/always), or `improvement_scan` (`action`: start/stop).",
        inputSchema: updateEngineSettingsSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (input) => run(updateEngineSettings(input)),
    );
    server.registerTool(
      "list_projects",
      {
        description:
          "List registered engine projects in the order the Goal scheduler serves them, each with `id`, `name`, `root`, `order` (its place in that order from 0; absent when the app has not placed it) and `hidden: true` on an archived one. Read one project's settings with read_project. Pass `folder` to filter to the project owning that path; pass `includeHidden: true` to include archived projects. Read-only.",
        inputSchema: listProjectsSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(listProjects(input)),
    );
    server.registerTool(
      "read_project",
      {
        description:
          "Read one registered project, named by `project` (its id, or a name no other project shares) or by `folder` (a path in it): `id`, `name`, `root`, `order`, `permissionMode`, `crossRecallExcluded`, `hiddenAt`, `folderMissing`, `protectedBranches` and `goalOrder`. Archived projects are found too. Read-only.",
        inputSchema: readProjectSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(readProject(input)),
    );
    server.registerTool(
      "configure_project",
      {
        description:
          'Register a folder as an engine project (`action: "register"`, `folder`) or update an existing project (`action: "update"`, `project` or `folder`, plus any of `permissionMode` ask/auto/full, `crossRecallExcluded`, `hidden`, `protectedBranches`). Refusals include `{ error, reason }` when the app provides one.',
        inputSchema: configureProjectSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (input) => run(configureProject(input)),
    );
    server.registerTool(
      "configure_compatible_endpoint",
      {
        description:
          "Manage OpenAI-compatible endpoints and account/endpoint labels without accepting or exposing API keys. `change.action`: `add_endpoint` (`baseUrl`, `label?`), `update_endpoint` (`endpoint`, `baseUrl` — keeps any stored keychain key), `rename` (`provider`, `account`, `label`), `remove_endpoint` (`endpoint`), `discover_models` (`endpoint`), `save_model` (`endpoint`, `model`), `remove_model` (`endpoint`, `modelId`), or `test_model` (`endpoint`, `modelId`).",
        inputSchema: configureCompatibleEndpointSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      },
      (input) => run(configureCompatibleEndpoint(input)),
    );
    server.registerTool(
      "read_goal_agents",
      {
        description:
          "Inspect a Goal conversation's subagents, card worktree folders, and saved transcripts. Without `subagent`, lists subagent statuses (filtered to `card` with its `cardFolder` when `card` is an id or `#number`). With `subagent` (id or unique name), reads its newest `limit` messages (default 50, paged by `before`), summarized tool call states, `activeRun`, and `cardFolder` for board card agents. Read-only.",
        inputSchema: readGoalAgentsSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input) => run(readGoalAgents(input)),
    );
    server.registerTool(
      "manage_knowledge_jobs",
      {
        description:
          "Read or control a project's knowledge base batch jobs without touching SQLite. `action`: `status` (default), `start_tracking` (backfill and run provenance/topic tracking; optional `retryFailed`), `stop_tracking`, `start_wiki` (propose wiki entries from non-superseded memory as a draft wiki proposal; it waits in `pendingWikiProposals` for a person to approve or discard it in the app, and Base does not change until then), or `stop_wiki`. Pass `folder` or `projectId`.",
        inputSchema: manageKnowledgeJobsSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (input) => run(manageKnowledgeJobs(input)),
    );
    server.registerTool(
      "control_goal_session",
      {
        description:
          "Run a control action on one engine conversation. `command.action`: `answer_approval` (`approvalId`, `approved`), `message_subagent` (`subagent` id or unique name, `text`), `enqueue_message` (`text`, `delivery?`: wake/interrupt), `read_queue`, `remove_queued` (`messageId`), `set_permission_mode` (`permissionMode`: supervised/ask/auto/full or null to inherit project), `read_skills`, `set_disabled_skills` (`disabledSkills`), `rename` (`title` or null), `cancel_run`, or `compact`.",
        inputSchema: controlGoalSessionSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      (input) => run(controlGoalSession(input)),
    );
    return server;
  };

  const mcp = createMcpHandler(serverFor);
  const allowedHosts = localhostAllowedHostnames();
  const allowedOrigins = localhostAllowedOrigins();
  // Promise boundary: the app's route answers a web Request with a Response.
  const handle = (request: Request): Promise<Response> => {
    const refusal =
      hostHeaderValidationResponse(request, allowedHosts) ??
      originValidationResponse(request, allowedOrigins) ??
      Option.match(presentedToken(request), {
        onNone: unauthorized,
        onSome: (presented) => (sameToken(presented, token) ? undefined : unauthorized()),
      });
    return refusal === undefined ? mcp.fetch(request) : Promise.resolve(refusal);
  };
  return { handle, tokenFile: mcpTokenFile(storage.path) };
});
