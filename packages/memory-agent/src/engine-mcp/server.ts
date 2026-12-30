import {
  type CallToolResult,
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  McpServer,
  originValidationResponse,
  type StandardSchemaWithJSON,
  type ToolAnnotations,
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
import type {
  EngineApi,
  EngineRequestFailed,
  ProjectSummary,
  RunSummary,
} from "../acp/engine-api.ts";
import { SessionChange, type SubagentTranscript } from "../api/engine-api/sessions.ts";
import { ProjectMemoryBatchCommand, ProjectMemoryBatchesView } from "../api/engine-api/projects.ts";
import {
  EmbeddingCommand,
  ImageSettingsCommand,
  ConversationImportCommand,
  KagiCommand,
  BoardSettingsCommand,
  ScanCommand,
} from "../api/engine-api/settings.ts";
import {
  CrossProviderImageConsentMode,
  EmbeddingChoice,
  GoalTaskConcurrency,
  ConversationContextStrategyId,
  SummaryStartPercent,
} from "../settings/contracts.ts";
import { EngineDataDirectory } from "../settings/storage-folder.ts";
import { ConversationImportOverview } from "../conversation-imports/contracts.ts";
import { ScanState } from "../improvements/contracts.ts";
import {
  BoardChange,
  type BoardChangeRefused,
  DecisionReply,
  type GoalBoard,
  goalBoard,
  type GoalBoardApi,
  type ShownGoalTask,
  type ShownDecision,
} from "../goal-board-client/goal-board-client.ts";
import { goalBranchOf } from "../goal-board-client/goal-branch.ts";
import { ChangeEvents } from "../events/changes.ts";
import { GoalMergeState, ProtectedBranches } from "../goal-board/contracts.ts";
import { GoalTaskPendingReason, VerdictFailure } from "../goal-board/goal-task-failure-reasons.ts";
import { BoardEdits } from "../goal-board/board-edits.ts";
import { approveSpec } from "../goal-board/goal-merge-queue.ts";
import { GoalOrchestration } from "../goal-board/goal-orchestration.ts";
import {
  DownloadPurpose,
  EmbeddingOverview,
  ModelDownload,
} from "../memory/embedding/contracts.ts";
import { readStructuredEvidence, traceStructuredEvidence } from "../memory/evidence.ts";
import type { MemoryEdgeSearch } from "../memory/edge-search.ts";
import type { StatementInterpretations } from "../memory/interpretations.ts";
import type { MemoryNodes } from "../memory/nodes.ts";
import { MemorySearch } from "../memory/search.ts";
import { closedJsonSchema } from "../model/tool-schema.ts";
import { SubscriptionQuotaReport } from "../oauth/contracts.ts";
import { optionalProperty } from "../optional-property.ts";
import {
  ModelRole,
  ModelSelection,
  type ModelSelection as ModelSelectionType,
  ProviderId,
  SubscriptionAccountProvider,
} from "../providers/contracts.ts";
import { CompatibleEndpointModelInput } from "../providers/compatible-endpoint-settings.ts";
import { roleSlotAccountMode } from "../providers/role-accounts.ts";
import {
  type ListedProject,
  PermissionMode,
  ProjectPermissionMode,
} from "../projects/contracts.ts";
import { projectOfFolder } from "../projects/folder-project.ts";
import { ProjectVocabulary } from "../projects/project-vocabulary.ts";
import { EditVocabularyInput, editVocabularySpec } from "../projects/vocabulary-entries.ts";
import { goalMergeBriefing } from "../goal-board/goal-merge-briefing.ts";
import { sessionProjectFinder } from "../sessions/session-project.ts";
import type { DomainQuestion } from "../questions/contracts.ts";
import { allCopyText, domainQuestionBundles } from "../questions/markdown.ts";
import { DomainQuestions } from "../questions/questions.ts";
import { UserMessageDelivery } from "../queued-messages/queue-state.ts";
import { path } from "../runtime/synchronous-path.ts";
import { findMemoryUse, readEvidence, traceEvidence } from "../tools/memory.ts";
import { type Adr, AdrStatus } from "../wiki/contracts.ts";
import { type Overlay, Wiki } from "../wiki/wiki.ts";
import { noGoalTasks } from "../goals/goal-task.ts";
import { engineMcpToken, mcpTokenFile } from "./token.ts";
import { waitForBoard } from "./wait-board.ts";

/** The services the memory tools read with: the search, and what reading and tracing a memory node use. */
type MemoryReads = MemorySearch | MemoryNodes | MemoryEdgeSearch | StatementInterpretations;

/** What the wiki tools use: the wiki, the vocabulary, and the store that names a conversation's Goal. */
type WikiUses = Wiki | ProjectVocabulary | SqlClient.SqlClient;

/** What the question, briefing and Overlay tools use besides the wiki's. */
type FactoryUses = DomainQuestions | BoardEdits | GoalOrchestration | ChangeEvents;

type ToolAnswer = Effect.Effect<
  CallToolResult,
  EngineRequestFailed,
  | MemoryReads
  | WikiUses
  | FactoryUses
  | FileSystem.FileSystem
  | ChildProcessSpawner.ChildProcessSpawner
>;

const readOnlyTool = { readOnlyHint: true, openWorldHint: false };
const changingTool = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const destructiveTool = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

/**
 * The engine's MCP endpoint: Goals, their boards and stored memory as tools for other agents (a
 * Claude or Codex thread in t3code, any MCP client on this computer). The tools hold no engine
 * logic: the board goes through the engine's HTTP API as the `/board` command does, and memory
 * through the same search `find_memory` runs.
 */

/** The engine API calls the tools make: the board's, and the ones that list Goals. */
export type EngineMcpApi = GoalBoardApi &
  Pick<
    EngineApi,
    | "version"
    | "sessionState"
    | "sessions"
    | "createSession"
    | "changeGoalState"
    | "models"
    | "subscriptionAccounts"
    | "selectAccount"
    | "compatibleEndpoints"
    | "selectCompatibleEndpoint"
    | "selectDefaultModel"
    | "setRoleModel"
    | "setSessionModel"
    | "accountQuota"
    | "boardSettings"
    | "skillSelectionSettings"
    | "improvementModelSettings"
    | "selectedModel"
    | "listedProjects"
    | "addProject"
    | "updateProject"
    | "projectBoardSettings"
    | "projectMemoryBatches"
    | "projectMemoryBatchAction"
    | "setProtectedBranches"
    | "setBoardSettings"
    | "conversationSettings"
    | "setConversationSettings"
    | "memorySearchSettings"
    | "setMemorySearchSettings"
    | "embeddingSettings"
    | "embeddingAction"
    | "modelDownloads"
    | "retryModelDownload"
    | "interpretationSettings"
    | "retryInterpretation"
    | "conversationImports"
    | "editConversationImports"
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
    | "discoverCompatibleEndpointModels"
    | "saveCompatibleEndpointModel"
    | "removeCompatibleEndpointModel"
    | "testCompatibleEndpointModel"
    | "subagentStatuses"
    | "subagentTranscript"
    | "messageSubagent"
    | "goalTaskFolder"
    | "answerApproval"
    | "addQueuedMessage"
    | "queuedMessages"
    | "removeQueuedMessage"
    | "setSessionPermissionMode"
    | "sessionSkills"
    | "setDisabledSkills"
    | "renameSession"
    | "cancel"
    | "compact"
  >;

const Folder = Schema.String.annotate({
  description:
    "An absolute path in the project: its root, a folder inside it, or the top of a Git Worktree of its repository. Your working folder.",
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
        "`summary` keeps on each Goal task only number, id, title, status, dependsOn, risk, suspended, awaitingApproval, failures, notBefore, pendingReason and commitSha; `full` (the default) keeps every field.",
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
const EditGoalBoardInput = Schema.Struct({ conversation: Conversation, change: BoardChange });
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
const ListWikiInput = Schema.Struct({
  folder: Folder,
  conversation: WikiConversation,
  previousGoalInstanceId: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        "Compare this previous Goal's decisions with the current wiki. Historical approval and verification do not apply to a new Goal.",
    }),
  ),
});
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
      description: "Part of a koreanName or englishName, case aside; every entry when left out.",
    }),
  ),
  conversation: WikiConversation,
});
const EditVocabularyToolInput = Schema.Struct({
  folder: Folder,
  ...EditVocabularyInput.fields,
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
    description: "The question's questionId, or `#number` from read_domain_questions.",
  }),
  choiceId: Schema.String.annotate({ description: "The id of one of the question's choices." }),
  note: Schema.optionalKey(
    Schema.String.annotate({ description: "Additional context in the respondent's own words." }),
  ),
});
const ApproveOverlayInput = Schema.Struct({
  specVersion: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: "The specVersion from read_goal_merge_briefing.",
    }),
  ),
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
      description: "True includes each signed-in provider's or endpoint's selectable model list.",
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
const EditModelSelectionInput = Schema.Struct({
  target: ModelSelectionTarget.annotate({
    description:
      "Which model slot to update: default (the engine's global selected model), planner, goalTaskAgent, verifier, skillSelection, improvement, or conversation.",
  }),
  conversation: Schema.optionalKey(Conversation),
  model: Schema.NullOr(ModelSelection).annotate({
    description:
      "Model selection ({ provider, model, reasoningEffort, account? }; account is required for openai-compatible and optional on roles/conversations for anthropic/openai to pin an account id or label), or null (turns skillSelection off; clears a role or conversation override to follow the default model; not allowed for default).",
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
const EngineSettingsEdit = Schema.Union([
  Schema.Struct({
    setting: Schema.Literal("concurrency"),
    concurrency: Schema.NullOr(GoalTaskConcurrency),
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
    setting: Schema.Literal("context_strategy"),
    contextStrategy: ConversationContextStrategyId,
  }),
  Schema.Struct({
    setting: Schema.Literal("memory_search"),
    crossProjectMemorySearch: Schema.optionalKey(Schema.Boolean),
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
    setting: Schema.Literal("conversation_imports"),
    action: Schema.Literals(["run", "enable", "disable", "restart", "set_interpret"]),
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
    setting: Schema.Literal("cross_provider_image"),
    mode: CrossProviderImageConsentMode,
  }),
  Schema.Struct({
    setting: Schema.Literal("improvement_scan"),
    action: Schema.Literals(["start", "stop"]),
  }),
]);
const EditEngineSettingsInput = Schema.Struct({ change: EngineSettingsEdit });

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
const EditProjectInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("register"),
    folder: Folder,
  }),
  Schema.Struct({
    action: Schema.Literal("update"),
    project: Schema.optionalKey(Schema.NonEmptyString),
    folder: Schema.optionalKey(Folder),
    permissionMode: Schema.optionalKey(ProjectPermissionMode),
    crossProjectMemorySearchExcluded: Schema.optionalKey(Schema.Boolean),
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
    action: Schema.Literal("edit_endpoint"),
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
    action: Schema.Literal("write_model"),
    endpoint: Schema.NonEmptyString,
    model: CompatibleEndpointModelInput,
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
const EditProviderAccountInput = Schema.Struct({ change: CompatibleEndpointChange });

const ReadSubagentsInput = Schema.Struct({
  conversation: Conversation,
  subagent: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        "Subagent id or unique name to read its transcript; omitted lists all subagents.",
    }),
  ),
  goalTask: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: "Goal task id or `#number` to filter subagents and read its worktree folder.",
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

const ControlConversationCommand = Schema.Union([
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
    action: Schema.Literal("add_queued_message"),
    text: Schema.NonEmptyString,
    delivery: Schema.optionalKey(UserMessageDelivery),
  }),
  Schema.Struct({ action: Schema.Literal("read_queued_messages") }),
  Schema.Struct({
    action: Schema.Literal("remove_queued_message"),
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
const ControlConversationInput = Schema.Struct({
  conversation: Conversation,
  command: ControlConversationCommand,
});

const ControlMemoryBatchesInput = Schema.Struct({
  folder: Schema.optionalKey(Folder),
  projectId: Schema.optionalKey(
    Schema.String.annotate({
      description: "Project id (or name/root) as list_projects names it.",
    }),
  ),
  action: Schema.optionalKey(
    Schema.Literals([
      "status",
      "start_tracking",
      "stop_tracking",
      "start_wiki_drafting",
      "stop_wiki_drafting",
    ]),
  ),
  retryFailed: Schema.optionalKey(Schema.Boolean),
});
const encodeMemoryBatchesView = Schema.encodeEffect(ProjectMemoryBatchesView);

const instructions = `Tools of the context-agent engine on this computer: its Goals, their boards, and its stored memory.
A Goal belongs to one engine conversation. Its Goal board shows the Goal tasks of its Plan; when the Plan is approved the board runs. Goal task agents use separate Git Worktrees when available. Otherwise they work one at a time in the project folder.
Start with list_goals (pass your working folder); start_goal turns a conversation (or a new one in your folder) into a Goal, with stageOnly to stop at a ready Plan for review. Read one board with read_goal_board, make one change at a time with edit_goal_board (a Goal task, the Plan, or the board as a whole), wait on a board without polling with wait_goal_board (it returns when the board needs you or changes), and answer a decision the board waits for with answer_developer_decision. A change acts at once, as a person's change on the board does; the engine refuses what a Goal task's state does not allow and answers with a reason code.
Inspect a Goal's subagents, Goal task worktree folder and transcript with read_subagents; answer tool approvals, message subagents, manage the message queue, permission mode, disabled skills, title, cancel or compact with control_conversation.
Look up what the engine remembers of the project with find_memory, read a match's whole original with read_evidence (a long one in pages; matchedSpan.start is the offset of the matching part), and follow it back to the user statement it answered, with the corrections made since, with trace_evidence.
Read the project's wiki (domain pages and rules, ADRs, vocabulary) with list_wiki, read_wiki_page and read_vocabulary; pass a conversation to see its Goal's Overlay on top of Base. Add, change or remove a word as the user confirmed it with edit_vocabulary.
A Goal's domain questions read with read_domain_questions (copy-paste text per role) and take an answer with answer_domain_question; read_goal_merge_briefing shows what the Goal changes before it merges, and approve_wiki_overlay locks or unlocks its spec.
Read and edit global engine settings with read_engine_settings and edit_engine_settings, and manage registered projects and protected branches with list_projects, read_project and edit_project.
list_provider_accounts shows each provider's subscription accounts, compatible endpoints (with URL, key presence and registered models), quota, optional model lists and role slots (never a credential); select_provider_account switches a provider's active account or endpoint cleanly without altering role slots; edit_model_selection sets or clears the default model, a conversation's model, or an individual role slot (planner, goalTaskAgent, verifier, skillSelection, improvement); edit_provider_account manages compatible endpoints, renames accounts/endpoints, discovers models, registers/removes models and tests models without ever taking or returning credentials.`;

const jsonText = Schema.fromJsonString(Schema.Unknown);
const encodeEmbedding = Schema.encodeEffect(EmbeddingOverview);
const encodeDownloads = Schema.encodeEffect(Schema.Array(ModelDownload));
const encodeConversationImports = Schema.encodeEffect(ConversationImportOverview);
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
const goalOf = ({ goalState }: RunSummary) =>
  goalState.phase === "chat" || goalState.goal === null
    ? null
    : { statement: goalState.goal.statement, status: goalState.goal.status };

/** A decision as the model reads it: what it asks under `kind`, its facts apart, no `_tag`. */
const decisionView = (decision: ShownDecision) => ({
  request: decision.request,
  goalTask: decision.goalTask,
  kind: decision.kind._tag,
  facts: Struct.omit(decision.kind, ["_tag"]),
  factsChanged: decision.factsChanged,
  choices: decision.choices,
});

type PendingApproval = EngineApi["approvals"] extends (
  sessionId: string,
) => Effect.Effect<ReadonlyArray<infer Approval>, EngineRequestFailed>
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

/** A call waiting for approval as the model reads it: only a subagent's call waits here. */
const approvalView = (approval: PendingApproval) => ({
  id: approval.id,
  requester: { kind: "subagent", ...approval.requester },
  toolName: approval.toolName,
  argumentsJson: approval.argumentsJson,
});

/**
 * A tagged value as its JSON reads, with its case under `key` instead of `type`. A field
 * already named `key` (GoalTaskPendingReason.DecisionRequested's `reason`) moves to `decisionRequest<Key>` so it is kept.
 */
const caseUnder = <const K extends string>(
  key: K,
  { type, ...fields }: { readonly type: string },
) => {
  const own = Object.entries(fields);
  const renamed = own.map(([name, value]) =>
    name === key
      ? [`decisionRequest${key.charAt(0).toUpperCase()}${key.slice(1)}`, value]
      : [name, value],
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
/** Why a Goal task is pending, as the model reads it: `{ reason: <case>, ...fields }` (DecisionRequested's own reason under `decisionRequestReason`). */
const pendingReasonCaseUnder = encodedCase(GoalTaskPendingReason);
export const pendingReasonCase = (pendingReason: GoalTaskPendingReason) =>
  pendingReasonCaseUnder("reason", pendingReason);
const mergeCase = encodedCase(GoalMergeState);
const verdictCase = encodedCase(VerdictFailure);

/** A Goal task as the model reads it: why Goal orchestration stopped it as `{ reason, ...fields }`, no `_tag`. */
const optionalGoalTaskView = (goalTask: Option.Option<ShownGoalTask>) =>
  Option.match(goalTask, { onNone: () => Effect.succeed(null), onSome: goalTaskView });

const goalTaskView = Effect.fnUntraced(function* (goalTask: ShownGoalTask) {
  return {
    ...goalTask,
    pendingReason:
      goalTask.pendingReason === null ? null : yield* pendingReasonCase(goalTask.pendingReason),
  };
});

/** The fields a Goal task keeps in the 요약 뷰 (`view: "summary"`). */
const summaryKeys = [
  "number",
  "id",
  "title",
  "status",
  "dependsOn",
  "risk",
  "suspended",
  "awaitingApproval",
  "failures",
  "notBefore",
  "pendingReason",
  "commitSha",
] as const;

/** The running part of a board as the model reads it. */
const runningView = Effect.fnUntraced(function* (
  running: NonNullable<GoalBoard["running"]>,
  goalBranch: string | null | undefined,
) {
  return {
    orchestrationStopped: running.orchestrationStopped,
    paused: running.paused,
    unverifiedGoalTasks: running.unverifiedGoalTasks,
    unverifiedExpectedResults: running.unverifiedExpectedResults,
    targetBranch: running.targetBranch,
    otherGoals: running.otherGoals.map((other) =>
      Struct.pick(other, ["conversation", "title", "statement", "waitedFor"]),
    ),
    goalInstanceId: running.goalInstanceId,
    mode: running.mode,
    ...optionalProperty("goalBranch", goalBranch),
    plannerStalled: running.plannerStalled,
    waitingOn: running.waitingOn,
    allGoalTasksSuspended: running.allGoalTasksSuspended,
    merge: running.merge === null ? null : yield* mergeCase("state", running.merge),
    unverifiedGoal:
      running.unverifiedGoal === null
        ? null
        : {
            failure: yield* verdictCase("reason", running.unverifiedGoal.failure),
            needsUser: running.unverifiedGoal.needsUser,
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
  const goalTasks = yield* Effect.forEach(board.goalTasks, goalTaskView, { concurrency: 1 });
  return {
    ...(board.approval && { approval: board.approval }),
    plan: board.plan,
    boardRunning: board.running !== null,
    running: board.running === null ? null : yield* runningView(board.running, options.goalBranch),
    goalTasks: goalTasks.map((goalTask) =>
      options.view === "summary" ? Struct.pick(goalTask, summaryKeys) : goalTask,
    ),
    decisions: board.decisions.map(decisionView),
  };
});

/** A refused change or answer: the code, and the name or the choices it was refused for. */
const refusedChange = (failure: BoardChangeRefused) =>
  refused({
    error: failure.reason,
    ...optionalProperty("goalTask", failure.goalTask),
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
  const storage = yield* EngineDataDirectory;
  const token = yield* engineMcpToken(storage.path);
  const context = yield* Effect.context<
    | MemoryReads
    | WikiUses
    | FactoryUses
    | FileSystem.FileSystem
    | ChildProcessSpawner.ChildProcessSpawner
  >();
  const release = yield* api.version.pipe(
    Effect.map(({ release }) => release),
    Effect.orElseSucceed(() => "0.0.0"),
  );
  const board = goalBoard(api);

  /** A folder as the engine stores project roots: resolved through its links when it exists. */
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
    boardRunning: boolean,
    state: RunSummary,
  ) {
    const owner = yield* goalOwnerOf(conversation);
    const running = boardRunning ? (yield* board.read(conversation)).running : null;
    const goalInstanceId = running?.goalInstanceId ?? owner?.goalInstanceId ?? null;
    const goalBranch =
      goalInstanceId === null
        ? null
        : yield* goalBranchOf(project.root, goalInstanceId, running?.mode ?? null);
    return { goalInstanceId, goalBranch, stageOnly: state.goalState.stageOnly ?? false };
  });

  /** A project's open Plans, then its conversations with a draft Goal and no Plan yet. */
  const goalsOf = (project: ProjectSummary) =>
    Effect.gen(function* () {
      const boards = yield* api.projectBoards(project.id);
      const planned = yield* Effect.forEach(
        boards,
        (listed) =>
          Effect.flatMap(api.sessionState(listed.sessionId), (state) =>
            Effect.map(goalIdsOf(project, listed.sessionId, listed.boardRunning, state), (ids) => ({
              conversation: listed.sessionId,
              title: listed.sessionTitle,
              goal: goalOf(state),
              plan: listed.plan,
              order: listed.position + 1,
              boardRunning: listed.boardRunning,
              counts: listed.counts,
              awaitingApproval: listed.awaitingApproval.map(({ goalTaskId, title }) => ({
                goalTask: goalTaskId,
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
              state.goalState.plan === null;
            return draft
              ? Effect.map(goalIdsOf(project, session.id, false, state), (ids) => [
                  {
                    conversation: session.id,
                    title: session.title ?? null,
                    goal,
                    plan: null,
                    order: null,
                    boardRunning: false,
                    counts: noGoalTasks,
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
      stageOnly: state.goalState.stageOnly ?? false,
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

  /** The Goal's Overlay status, and how many entries its spec has (without an Overlay: null, 0). */
  const overlayOf = Effect.fn("EngineMcp.overlayOf")(function* (
    projectId: string | null,
    goalInstanceId: string | null,
  ) {
    if (projectId === null || goalInstanceId === null) return { status: null, specEntries: 0 };
    const wiki = yield* Wiki;
    const overlay = yield* wiki.findOverlay(projectId, goalInstanceId);
    return {
      status: Option.getOrNull(Option.map(overlay, (found) => found.status)),
      specEntries: yield* wiki.countSpecEntries(projectId, goalInstanceId),
    };
  }, Effect.orDie);

  const waitBoard = Effect.fn("EngineMcp.waitBoard")(function* ({
    conversation,
    timeoutMs,
    waitForChange,
  }: typeof WaitBoardInput.Type) {
    const events = yield* ChangeEvents;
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

  const editGoalBoard = Effect.fn("EngineMcp.editGoalBoard")(function* ({
    conversation,
    change,
  }: typeof EditGoalBoardInput.Type) {
    if (change.action === "start" && change.approval === undefined)
      return yield* refused({ error: "plan_outdated" });
    return yield* board.change(conversation, change).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (changed) {
          const shown = yield* boardView(changed.board);
          return yield* answered({
            changed: change.action,
            goalTask: yield* optionalGoalTaskView(changed.goalTask),
            now: yield* optionalGoalTaskView(changed.now),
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
            goalTask: yield* optionalGoalTaskView(done.goalTask),
            now: yield* optionalGoalTaskView(done.now),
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
   * in the folder's project: a memory node of another project is not found.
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
        LEFT JOIN goal_identities g ON g.session_id = s.id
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
      execute: (input) => sql`SELECT g.goal_instance_id FROM goal_identities g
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
    previousGoalInstanceId,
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
          previousGoals: yield* wiki.goalHistorySources(projectId),
          ...(previousGoalInstanceId && {
            previousGoal: yield* wiki.readGoalHistory({
              projectId,
              goalInstanceId: previousGoalInstanceId,
            }),
          }),
          goalInstanceId: Option.getOrNull(Option.map(overlay, (active) => active.goalInstanceId)),
          overlayStatus: Option.getOrNull(Option.map(overlay, ({ status }) => status)),
          // Conflicts name their type in a plain field: the model never sees a _tag.
          conflicts: conflicts.map(({ _tag, ...fields }) => ({ conflict: _tag, ...fields })),
          domainPages: index.domainPages,
          knowledgeArticles: index.knowledgeArticles,
          adrs: index.adrs,
          vocabularyEntryCount: index.vocabularyEntryCount,
          challengedProvenance: challenged.map(({ memoryNodeId }) => memoryNodeId),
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
      Effect.map(
        wiki.findVocabularyEntries(projectId, overlay, (query ?? "").trim()),
        (entries) => ({
          baseRevision,
          goalInstanceId: Option.getOrNull(Option.map(overlay, (active) => active.goalInstanceId)),
          entries,
        }),
      ).pipe(Effect.flatMap(answered)),
    );
  });

  const editVocabulary = Effect.fn("EngineMcp.editVocabulary")(function* ({
    folder,
    ...changes
  }: typeof EditVocabularyToolInput.Type) {
    const project = yield* projectAt(yield* api.projects, folder);
    if (Option.isNone(project)) return yield* refused({ error: "project_not_found", folder });
    return yield* (yield* ProjectVocabulary).save(project.value.id, changes).pipe(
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
        sessionProjectFinder(sql)(conversation).pipe(
          Effect.orDie,
          Effect.map(Option.map((projectId) => ({ conversation, projectId, created: false }))),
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
    if (before.goalState.phase === "running")
      return yield* refused({ error: "goal_already_running", conversation });
    if (before.goalState.phase !== "planning" || input.stageOnly !== undefined)
      yield* api.changeGoalState(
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
      phase: after.goalState.phase,
      stageOnly: after.goalState.stageOnly ?? false,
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
      const owner = yield* Effect.orDie(sessionProjectFinder(sql)(conversation));
      if (Option.isNone(owner))
        return yield* refused({ error: "conversation_not_found", conversation });
      const projectId = owner.value;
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

  const readDomainQuestions = Effect.fn("EngineMcp.readDomainQuestions")(function* ({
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
          const store = yield* DomainQuestions;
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
            bundles: domainQuestionBundles(questions),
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
    const store = yield* DomainQuestions;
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
      bundles: domainQuestionBundles(questions),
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
        const store = yield* DomainQuestions;
        const questions = yield* store.listQuestions(projectId, goalInstanceId);
        const named = question.trim();
        const number = /^#(\d+)$/.exec(named)?.[1];
        const found = questions.find((candidate) =>
          number === undefined
            ? candidate.questionId === named
            : candidate.number === Number(number),
        );
        if (found === undefined) return yield* refused({ error: "question_not_found", question });
        const actions = yield* BoardEdits;
        const events = yield* ChangeEvents;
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

  const readGoalMergeBriefing = Effect.fn("EngineMcp.readGoalMergeBriefing")(function* ({
    conversation,
  }: typeof ConversationOnlyInput.Type) {
    return yield* goalOfConversation(conversation, ({ projectId, goalInstanceId }) =>
      Effect.flatMap(goalMergeBriefing(projectId, goalInstanceId), (briefing) => {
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
    specVersion,
  }: typeof ApproveOverlayInput.Type) {
    return yield* goalOfConversation(conversation, ({ projectId, goalInstanceId }) =>
      Effect.gen(function* () {
        const wiki = yield* Wiki;
        const events = yield* ChangeEvents;
        const goalOrchestration = yield* GoalOrchestration;
        /** The Overlay's status after the change, with the board told and its orchestration woken. */
        const changed = Effect.gen(function* () {
          const overlay = yield* wiki.findOverlay(projectId, goalInstanceId);
          const status = Option.getOrNull(Option.map(overlay, (found) => found.status));
          yield* events.publishSession(conversation, "run-state");
          yield* goalOrchestration.poke(goalInstanceId);
          return yield* answered({ action, goalInstanceId, overlayStatus: status });
        });
        return yield* Match.value(action).pipe(
          Match.when("approve", () =>
            approveSpec({ projectId, goalInstanceId, specVersion }).pipe(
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
          Match.when("reopen", () =>
            Effect.andThen(
              wiki.changeSpec(
                projectId,
                goalInstanceId,
                specVersion !== undefined ? { goalInstanceId, specVersion } : undefined,
                "reopen",
              ),
              changed,
            ),
          ),
          Match.exhaustive,
          Effect.catchTag("SpecChanged", () => refused({ error: "spec_changed" })),
          Effect.catchTags({
            OverlayNotFound: () => refused({ error: "overlay_not_found" }),
            OverlayNotActive: () => refused({ error: "overlay_not_active" }),
            OverlayEmpty: () => refused({ error: "spec_empty" }),
            DomainLayerImpure: () => refused({ error: "domain_impure" }),
          }),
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
  ): Effect.fn.Return<Result.Result<string, AccountResolutionFailure>, EngineRequestFailed> {
    const accounts: ReadonlyArray<{ readonly id: string; readonly label: string }> =
      provider === "openai-compatible"
        ? (yield* api.compatibleEndpoints).accounts
        : (yield* api.subscriptionAccounts(provider)).accounts;
    const exact = accounts.find(({ id }) => id === account);
    if (exact !== undefined) return Result.succeed(exact.id);
    const byLabel = accounts.filter(({ label }) => label.toLowerCase() === account.toLowerCase());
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

  const modelListView = (target: { readonly provider: string; readonly account?: string }) =>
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

  const withOptionalModelList = <A extends object, M>(
    base: A,
    models: Option.Option<ReadonlyArray<M>> | undefined,
  ) =>
    models === undefined
      ? base
      : Option.match(models, {
          onNone: () => ({ ...base, modelsUnavailable: true as const }),
          onSome: (list) => ({ ...base, models: list }),
        });

  const readCompatibleEndpointSection = Effect.fnUntraced(function* (includeModels: boolean) {
    const { accounts } = yield* api.compatibleEndpoints;
    const selectedCompatibleEndpointModel =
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
          ? yield* modelListView({ provider: "openai-compatible", account: endpoint.id })
          : undefined;
        return withOptionalModelList(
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
    return { compatibleEndpoints, selectedCompatibleEndpointModel };
  });

  /**
   * Each subscription provider's accounts, compatible endpoints, quota, selected model, optional
   * model lists and every role slot's model/mode. Never reads a token, apiKey or credential.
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
    const wantsCompatibleEndpoint =
      providerFilter === undefined || providerFilter === "openai-compatible";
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
        const models = includeModels ? yield* modelListView({ provider }) : undefined;
        return withOptionalModelList(
          {
            provider,
            accounts: accounts.accounts.map(({ id, label, selected }) => ({ id, label, selected })),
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
    const compatibleEndpointSection = wantsCompatibleEndpoint
      ? yield* readCompatibleEndpointSection(includeModels)
      : undefined;
    const [boardSettings, skillSelection, improvement] = yield* Effect.all(
      [api.boardSettings, api.skillSelectionSettings, api.improvementModelSettings],
      { concurrency: "unbounded" },
    );
    const summary = {
      providers: providerViews,
      roleSlots: {
        planner: roleSlot("planner", boardSettings.roleModels.planner),
        goalTaskAgent: roleSlot("goalTaskAgent", boardSettings.roleModels.goalTaskAgent),
        verifier: roleSlot("verifier", boardSettings.roleModels.verifier),
        skillSelection: roleSlot("skillSelection", skillSelection.model),
        improvement: roleSlot("improvement", improvement.model),
      },
    };
    return compatibleEndpointSection === undefined
      ? summary
      : { ...summary, ...compatibleEndpointSection };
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
      ? api.selectCompatibleEndpoint(resolved.success)
      : api.selectAccount(provider, resolved.success);
    return yield* answered(yield* providerAccounts(provider, false));
  });

  const withResolvedAccount = (chosen: ModelSelectionType, accountId: string): ModelSelectionType =>
    chosen.provider === "openai-compatible"
      ? { ...chosen, account: accountId }
      : { ...chosen, account: accountId };

  const resolveSelectionAccount = Effect.fn("EngineMcp.resolveSelectionAccount")(function* (
    chosen: ModelSelectionType | null,
  ): Effect.fn.Return<
    Result.Result<ModelSelectionType | null, AccountResolutionFailure>,
    EngineRequestFailed
  > {
    if (chosen === null) return Result.succeed<ModelSelectionType | null>(null);
    if (chosen.account === undefined) return Result.succeed<ModelSelectionType | null>(chosen);
    return Result.map(yield* resolveAccountId(chosen.provider, chosen.account), (accountId) =>
      withResolvedAccount(chosen, accountId),
    );
  });

  /** Explicitly updates one model slot (global default, role slot, or conversation) without affecting others. */
  const editModelSelection = Effect.fn("EngineMcp.editModelSelection")(function* ({
    target,
    conversation,
    model,
  }: typeof EditModelSelectionInput.Type) {
    if (target === "conversation" && conversation === undefined) {
      return yield* refused({ error: "invalid_input", target });
    }
    if (
      target === "default" &&
      (model === null || (model.provider !== "openai-compatible" && model.account !== undefined))
    ) {
      return yield* refused({ error: "invalid_input", target });
    }
    const resolved = yield* resolveSelectionAccount(model);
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
      Match.whenOr(
        "planner",
        "goalTaskAgent",
        "verifier",
        "skillSelection",
        "improvement",
        (role) =>
          Effect.flatMap(api.setRoleModel(role, selection), (saved) =>
            answered({ target, slot: roleSlot(role, saved) }),
          ),
      ),
      Match.exhaustive,
    );
  });

  /** Lists visible projects (and optionally hidden ones) with their board settings. */
  const allListedProjects = Effect.fnUntraced(function* (includeHidden: boolean) {
    const visible = yield* api.listedProjects();
    if (!includeHidden) return visible;
    const hidden = yield* api.listedProjects({ hidden: true });
    return [...visible, ...hidden];
  });

  /**
   * What a project list shows of a project: enough to tell projects apart (names repeat, roots
   * do not) and to name one to read_project. `order` is its place in the order the Goal Scheduler
   * serves projects, counted from 0, and absent when the engine has not placed it; `hidden` appears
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

  /** One project's settings and Goal Execution Order, which a project list leaves out. */
  const projectDetail = Effect.fnUntraced(function* (
    project: ListedProject,
    projectOrder: ReadonlyArray<string>,
  ) {
    const boardSettings = yield* api.projectBoardSettings(project.id);
    const order = projectOrder.indexOf(project.id);
    return {
      id: project.id,
      name: project.name,
      root: project.root,
      ...optionalProperty("order", order === -1 ? undefined : order),
      permissionMode: project.permissionMode,
      crossProjectMemorySearchExcluded: project.crossProjectMemorySearchExcluded,
      hiddenAt: project.hiddenAt,
      folderMissing: project.folderMissing,
      protectedBranches: boardSettings.protectedBranches,
      goalExecutionOrder: boardSettings.goalExecutionOrder,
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
    const readGoals = Effect.map(api.boardSettings, (boardSettings) => ({
      concurrency: { configured: boardSettings.configured, effective: boardSettings.effective },
    }));
    const readMemory = Effect.gen(function* () {
      const [conversation, memorySearch, embedding, downloads, interpretation, imports] =
        yield* Effect.all(
          [
            api.conversationSettings,
            api.memorySearchSettings,
            api.embeddingSettings,
            api.modelDownloads,
            api.interpretationSettings,
            api.conversationImports,
          ],
          { concurrency: "unbounded" },
        );
      return {
        ...conversation,
        memorySearch: { crossProjectMemorySearch: memorySearch.crossProjectMemorySearch },
        embedding: yield* encodeEmbedding(embedding).pipe(Effect.orDie),
        modelDownloads: yield* encodeDownloads(downloads).pipe(Effect.orDie),
        interpretation,
        imports: yield* encodeConversationImports(imports).pipe(Effect.orDie),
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
          crossProviderImageConsent: image.crossProviderImageConsent,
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

  const editEngineSettings = Effect.fn("EngineMcp.editEngineSettings")(function* ({
    change,
  }: typeof EditEngineSettingsInput.Type) {
    return yield* Match.value(change).pipe(
      Match.when({ setting: "concurrency" }, ({ concurrency }) =>
        Effect.flatMap(
          api.setBoardSettings(BoardSettingsCommand.cases.SetConcurrency.make({ concurrency })),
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
          const saved = yield* api.setBoardSettings(
            BoardSettingsCommand.cases.MoveProject.make({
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
      Match.when({ setting: "context_strategy" }, ({ contextStrategy }) =>
        Effect.flatMap(api.setConversationSettings({ contextStrategy }), (saved) =>
          answered({ setting: "context_strategy", contextStrategy: saved.contextStrategy }),
        ),
      ),
      Match.when({ setting: "memory_search" }, ({ crossProjectMemorySearch }) =>
        Effect.flatMap(
          api.setMemorySearchSettings({
            ...optionalProperty("crossProjectMemorySearch", crossProjectMemorySearch),
          }),
          (saved) =>
            answered({
              setting: "memory_search",
              crossProjectMemorySearch: saved.crossProjectMemorySearch,
            }),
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
      Match.when({ setting: "conversation_imports" }, ({ action, interpret }) => {
        if (action === "set_interpret" && interpret === undefined) {
          return refused({
            error: "invalid_input",
            setting: "conversation_imports",
            reason: "interpret required",
          });
        }
        const command = Match.value(action).pipe(
          Match.when("run", () => ConversationImportCommand.cases.run.make({})),
          Match.when("enable", () => ConversationImportCommand.cases.enable.make({})),
          Match.when("disable", () => ConversationImportCommand.cases.disable.make({})),
          Match.when("restart", () => ConversationImportCommand.cases.restart.make({})),
          Match.when("set_interpret", () =>
            ConversationImportCommand.cases.interpret.make({ interpret: interpret === true }),
          ),
          Match.exhaustive,
        );
        return api.editConversationImports(command).pipe(
          Effect.flatMap((overview) => encodeConversationImports(overview).pipe(Effect.orDie)),
          Effect.flatMap((imports) => answered({ setting: "conversation_imports", imports })),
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
                crossProviderImageConsent: image.crossProviderImageConsent,
              },
            }),
        ),
      ),
      Match.when({ setting: "cross_provider_image" }, ({ mode }) =>
        Effect.flatMap(
          api.imageAction(ImageSettingsCommand.cases.cross_provider_image.make({ mode })),
          (image) =>
            answered({
              setting: "cross_provider_image",
              image: {
                enabled: image.imageGenerationEnabled,
                crossProviderImageConsent: image.crossProviderImageConsent,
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

  const controlMemoryBatches = Effect.fn("EngineMcp.controlMemoryBatches")(function* ({
    folder,
    projectId,
    action = "status",
    retryFailed,
  }: typeof ControlMemoryBatchesInput.Type) {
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
      Match.when("status", () => api.projectMemoryBatches(targetId.success)),
      Match.when("start_tracking", () =>
        api.projectMemoryBatchAction(
          targetId.success,
          ProjectMemoryBatchCommand.cases.start_tracking.make({
            ...optionalProperty("retryFailed", retryFailed),
          }),
        ),
      ),
      Match.when("stop_tracking", () =>
        api.projectMemoryBatchAction(
          targetId.success,
          ProjectMemoryBatchCommand.cases.stop_tracking.make({}),
        ),
      ),
      Match.when("start_wiki_drafting", () =>
        api.projectMemoryBatchAction(
          targetId.success,
          ProjectMemoryBatchCommand.cases.start_wiki_drafting.make({}),
        ),
      ),
      Match.when("stop_wiki_drafting", () =>
        api.projectMemoryBatchAction(
          targetId.success,
          ProjectMemoryBatchCommand.cases.stop_wiki_drafting.make({}),
        ),
      ),
      Match.exhaustive,
    );
    const encoded = yield* encodeMemoryBatchesView(view).pipe(Effect.orDie);
    return yield* answered(encoded);
  });

  const listProjects = Effect.fn("EngineMcp.listProjects")(function* ({
    folder,
    includeHidden,
  }: typeof ListProjectsInput.Type) {
    const [listedProjects, { projectOrder }] = yield* Effect.all(
      [allListedProjects(includeHidden === true), api.boardSettings],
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
      [allListedProjects(true), api.boardSettings],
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

  const editProject = Effect.fn("EngineMcp.editProject")(function* (
    input: typeof EditProjectInput.Type,
  ) {
    return yield* Match.value(input).pipe(
      Match.when({ action: "register" }, ({ folder }) =>
        Effect.gen(function* () {
          const added = yield* api.addProject(yield* realFolder(folder));
          const listed = yield* allListedProjects(true);
          const found = listed.find(({ id }) => id === added.id);
          const { projectOrder } = yield* api.boardSettings;
          return yield* answered({
            action: "register",
            project: found === undefined ? added : yield* projectDetail(found, projectOrder),
          });
        }),
      ),
      Match.when(
        { action: "update" },
        ({
          project,
          folder,
          permissionMode,
          crossProjectMemorySearchExcluded,
          hidden,
          protectedBranches,
        }) =>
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
              ...optionalProperty(
                "crossProjectMemorySearchExcluded",
                crossProjectMemorySearchExcluded,
              ),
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
            const { projectOrder } = yield* api.boardSettings;
            return yield* answered({
              action: "update",
              project: yield* projectDetail(found, projectOrder),
            });
          }),
      ),
      Match.exhaustive,
    );
  });

  const editProviderAccount = Effect.fn("EngineMcp.editProviderAccount")(function* ({
    change,
  }: typeof EditProviderAccountInput.Type) {
    return yield* Match.value(change).pipe(
      Match.when({ action: "add_endpoint" }, ({ baseUrl, label }) =>
        Effect.flatMap(
          api.createCompatibleEndpoint({ baseUrl, ...optionalProperty("label", label) }),
          () =>
            Effect.flatMap(providerAccounts("openai-compatible", false), (view) => answered(view)),
        ),
      ),
      Match.when({ action: "edit_endpoint" }, ({ endpoint, baseUrl }) =>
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
          const { models } = yield* api.discoverCompatibleEndpointModels(resolved.success);
          return yield* answered({ endpointId: resolved.success, models });
        }),
      ),
      Match.when({ action: "write_model" }, ({ endpoint, model }) =>
        Effect.gen(function* () {
          const resolved = yield* resolveAccountId("openai-compatible", endpoint);
          if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
          yield* api.saveCompatibleEndpointModel(resolved.success, model);
          return yield* answered(yield* providerAccounts("openai-compatible", true));
        }),
      ),
      Match.when({ action: "remove_model" }, ({ endpoint, modelId }) =>
        Effect.gen(function* () {
          const resolved = yield* resolveAccountId("openai-compatible", endpoint);
          if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
          yield* api.removeCompatibleEndpointModel(resolved.success, modelId);
          return yield* answered(yield* providerAccounts("openai-compatible", true));
        }),
      ),
      Match.when({ action: "test_model" }, ({ endpoint, modelId }) =>
        Effect.gen(function* () {
          const resolved = yield* resolveAccountId("openai-compatible", endpoint);
          if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
          const result = yield* api.testCompatibleEndpointModel(resolved.success, modelId);
          return yield* answered({ endpointId: resolved.success, modelId, ok: result.ok });
        }),
      ),
      Match.exhaustive,
    );
  });

  const readSubagents = Effect.fn("EngineMcp.readSubagents")(function* ({
    conversation,
    subagent,
    goalTask,
    limit,
    before,
  }: typeof ReadSubagentsInput.Type) {
    const statuses = yield* api.subagentStatuses(conversation);
    if (subagent !== undefined) {
      const resolved = resolveSubagentId(statuses, subagent);
      if (Result.isFailure(resolved)) return yield* refused(resolved.failure);
      const page = yield* api.subagentTranscript(conversation, resolved.success, {
        limit: limit ?? 50,
        ...optionalProperty("before", before),
      });
      const goalTaskId = page.subagent.board?.goalTaskId ?? null;
      const goalTaskFolder =
        goalTaskId === null ? null : yield* api.goalTaskFolder(conversation, goalTaskId);
      return yield* answered({
        conversation,
        subagent: page.subagent,
        messages: page.messages.flatMap(summarizeTranscriptMessage),
        older: page.older,
        activeRun: page.activeRun?.runId ?? null,
        ...optionalProperty("goalTaskFolder", goalTaskId === null ? undefined : goalTaskFolder),
      });
    }
    if (goalTask !== undefined) {
      const current = yield* board.read(conversation);
      const named = goalTask.trim();
      const number = /^#(\d+)$/.exec(named)?.[1];
      const matched = current.goalTasks.find((candidate) =>
        number === undefined ? candidate.id === named : candidate.number === Number(number),
      );
      if (matched === undefined) return yield* refused({ error: "goal_task_not_found", goalTask });
      const goalTaskFolder = yield* api.goalTaskFolder(conversation, matched.id);
      return yield* answered({
        conversation,
        goalTask: matched.id,
        goalTaskFolder,
        agents: statuses.filter((agent) => agent.board?.goalTaskId === matched.id),
      });
    }
    return yield* answered({ conversation, agents: statuses });
  });

  const controlConversation = Effect.fn("EngineMcp.controlConversation")(function* ({
    conversation,
    command,
  }: typeof ControlConversationInput.Type) {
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
          const delivered = Match.value(sent).pipe(
            Match.tag("Queued", ({ message }) => ({
              delivery: "queued",
              messageId: message.id,
            })),
            Match.tag("GoalTaskReopened", ({ goalTaskId, goalTaskStatus }) => ({
              delivery: "goal_task_reopened",
              goalTaskId,
              goalTaskStatus,
            })),
            Match.tag("SentToPlanner", ({ goalTaskId, message }) => ({
              delivery: "sent_to_planner",
              goalTaskId,
              messageId: message.id,
            })),
            Match.exhaustive,
          );
          return yield* answered({ conversation, subagentId: resolved.success, ...delivered });
        }),
      ),
      Match.when({ action: "add_queued_message" }, ({ text, delivery }) => {
        const chosen = delivery ?? "wake";
        return Effect.flatMap(
          api.addQueuedMessage(conversation, { text, attachmentIds: [], delivery: chosen }),
          ({ id }) => answered({ conversation, messageId: id, delivery: chosen }),
        );
      }),
      Match.when({ action: "read_queued_messages" }, () =>
        Effect.flatMap(api.queuedMessages(conversation), ({ items }) =>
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
      Match.when({ action: "remove_queued_message" }, ({ messageId }) =>
        Effect.flatMap(api.removeQueuedMessage(conversation, messageId), () =>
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
   * Runs a tool in the engine's services. The engine's refusal (or an engine that did not answer) is the
   * tool's answer with its code; a failure the tool did not expect is logged and answered without
   * its details.
   */
  const run = (answer: ToolAnswer, signal?: AbortSignal) =>
    Effect.runPromiseWith(context)(
      answer.pipe(
        Effect.catchTag("EngineRequestFailed", ({ code, refusalReason }) =>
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

  /**
   * What registers one tool. Its schema is made once, since the SDK asks for a new server on each
   * request. A field the tool does not have is refused: left out in silence, the call would do
   * something other than what it asks.
   */
  const tool = <Input, Encoded>(
    name: string,
    {
      input,
      stopsWithTheCall = false,
      ...listed
    }: {
      readonly input: Schema.Codec<Input, Encoded>;
      readonly annotations: ToolAnnotations;
      readonly description: string;
      /** Whether the tool stops when its caller leaves; a change runs to its end. */
      readonly stopsWithTheCall?: boolean;
    },
    answer: (input: Input) => ToolAnswer,
  ) => {
    const { "~standard": decoder } = Schema.toStandardSchemaV1(input, {
      parseOptions: { onExcessProperty: "error" },
    });
    const jsonSchema = () => closedJsonSchema(input);
    const inputSchema: StandardSchemaWithJSON<Encoded, Input> = {
      "~standard": { ...decoder, jsonSchema: { input: jsonSchema, output: jsonSchema } },
    };
    return (server: McpServer) =>
      server.registerTool(name, { ...listed, inputSchema }, (given, { mcpReq }) =>
        run(answer(given), stopsWithTheCall ? mcpReq.signal : undefined),
      );
  };

  const tools = [
    tool(
      "list_goals",
      {
        input: ListGoalsInput,
        annotations: readOnlyTool,
        description:
          "List the Goals of the engine project a folder belongs to: each conversation with an open Plan, its Goal statement and status, the Plan's status, its place in the project's Goal Execution Order (`order`, from 1: the Goal Scheduler considers ready Goals in this order), how many Goal tasks stand in each column (backlog, ready, in_progress, verify, developer_decision, done, blocked), whether the board runs, and the Goal tasks waiting for approval. A conversation with a draft Goal (not completed or failed) and no Plan yet is listed too, with `plan` and `order` null, `boardRunning` false, every count 0 and `awaitingApproval` empty. Every item names its `goalInstanceId` (null before one), `goalBranch` (`ctx/goal/<goalInstanceId>` when the board runs in worktree mode or the branch exists, else null) and `stageOnly` (a ready Plan waits for review). Without `folder`, every project. Pass a Goal's `conversation` to read_goal_board, edit_goal_board and answer_developer_decision.",
      },
      listGoals,
    ),
    tool(
      "start_goal",
      {
        input: StartGoalInput,
        annotations: changingTool,
        description:
          "Start a Goal in a conversation: name one with `conversation`, or pass your working `folder` (and an optional `title`) to make a new conversation in its project. A Chat conversation moves to Goal planning; `stageOnly` true makes a ready Plan wait for review (edit_goal_board start runs it) even when the permission mode approves it. A conversation already planning only takes a given `stageOnly`; omitted keeps its value. Answers `{ conversation, projectId, phase, stageOnly, goalInstanceId }` (goalInstanceId null until the Goal is written), or `{ error }`: invalid_input (neither conversation nor folder), project_not_found, conversation_not_found, goal_already_running.",
      },
      startGoal,
    ),
    tool(
      "read_goal_board",
      {
        input: ReadBoardInput,
        annotations: readOnlyTool,
        description:
          "Read one conversation's Goal and its board: the Plan's version and status, whether the board runs, its Goal tasks in order, and the decisions it waits on a person for. Each Goal task has `number` (its place from 1), `id`, `title`, `description`, `status` (its column), `dependsOn` (Goal task ids), `acceptanceCriteria`, optional `boundaries`, `risk`, `requiredEvidence` and `developerDecision`, `suspended` (kept in backlog until resumed), `awaitingApproval` (added by the Goal's planner while the board runs; it waits for approval), `failures` (failures in a row), `notBefore` (clock milliseconds before which it is not run again, or null), `pendingReason` (why Goal orchestration stopped or delayed it, `{ reason, ...fields }`, or null; DecisionRequested keeps its own reason as `decisionRequestReason: { type: MissingPrerequisite|TooLarge|RuleUnclear, note }`) and `commitSha` (the Goal branch commit its work landed as, or null). `view` summary keeps on each Goal task only number, id, title, status, dependsOn, risk, suspended, awaitingApproval, failures, notBefore, pendingReason and commitSha. The answer names the Goal's `goalInstanceId` (null before a Goal), its `goalBranch` (`ctx/goal/<goalInstanceId>` when the board runs in worktree mode or the branch exists, else null) and `stageOnly` (a ready Plan waits for review). `running` (null unless the board runs) says whether its orchestration stopped (`orchestrationStopped`), whether the Goal is paused, which Goal tasks ended verification without a verdict (`unverifiedGoalTasks`), which expected results ended verification without a verdict (`unverifiedExpectedResults`), its `targetBranch`, the project's other Goals (`otherGoals`, each with `waitedFor`), its `goalInstanceId`, `mode` (worktree or sequential), `goalBranch`, `plannerStalled`, `waitingOn` (Goal instances not merged yet), `allGoalTasksSuspended` (each remaining Goal task is suspended or depends on a suspended Goal task), `merge` (`{ state, ...fields }` or null) and `unverifiedGoal` (`{ failure: { reason, ...fields }, needsUser }` when the Goal-level verification ended without a result, or null). Each decision has `request`, `goalTask` (null for the whole Goal), `kind`, `facts`, `factsChanged` and the `choices` it takes. `approvals` lists the conversation's tool calls waiting for the user's approval (`id`, `requester`, `toolName`, `argumentsJson`): `requester` is `{ kind: \"subagent\", subagentId, name }` (name may be null).",
      },
      readBoard,
    ),
    tool(
      "wait_goal_board",
      {
        description:
          "Wait until one conversation's Goal board needs you, instead of polling read_goal_board. Answers read_goal_board's full answer plus `overlay` (`{ status, specEntries }`: the Goal's Overlay status, null without one, and how many pages, rules, knowledge articles and ADRs it sets or deletes), with `reason` and `timedOut`. `reason` is the first that holds, in this order: decision (an open decision), approval (a tool call or Goal task waiting for approval, or a draft Overlay with `specEntries` above 0 to approve), all_goal_tasks_suspended (each remaining Goal task is suspended or depends on a suspended Goal task), orchestration_stopped, planner_stalled, blocked (the running board has no Goal task working, runnable or delayed, and a blocked Goal task), staged (stageOnly and a ready Plan not running yet), merged, completed, closed. With `waitForChange` false (the default) it answers at once when a reason holds, else when one comes. With `waitForChange` true it answers when the board changed since the call (its reason, or `changed`). After `timeoutMs` (default 30000, 100 to 120000) it answers `reason: \"timeout\", timedOut: true` with the board as it stands.",
        input: WaitBoardInput,
        annotations: readOnlyTool,
        stopsWithTheCall: true,
      },
      waitBoard,
    ),
    tool(
      "edit_goal_board",
      {
        input: EditGoalBoardInput,
        annotations: destructiveTool,
        description: `Make one change to a conversation's Goal board, as a person does on the board. The engine decides where a Goal task lands and refuses what its state does not allow. Name a Goal task by its id (stable) or \`#number\` from read_goal_board, and another conversation's Goal by its conversation id from list_goals (a unique start of 4 characters or more is enough). change.action:
Goal tasks:
- add: a new Goal task at the end of the Plan: \`title\`, optional \`description\`, \`acceptanceCriteria\`, \`dependsOn\` (Goal tasks), \`boundaries\`, \`risk\` (low, medium, high), \`requiredEvidence\`, \`developerDecision\`.
- edit: change \`goalTask\`'s fields; give only the ones to change (the same fields as add; null clears boundaries, risk, requiredEvidence or developerDecision). A Goal task an agent is working on gets a change request the Goal's planner resolves (\`requested\`: true).
- move: put \`goalTask\` in the place of \`to\`, a Goal task of the same column.
- suspend: keep a backlog or ready Goal task from running until it is resumed. resume: let the suspended \`goalTask\` follow its dependencies again. Both work on a draft or ready Plan before the board runs.
- requeue: put a Goal task back on the queue: a Goal task whose open decision is RetryExhausted gets the answer requeue; a Goal task with another kind of open decision is refused (decision_pending); else a blocked Goal task goes back to ready. When Goal orchestration had stopped (\`running.orchestrationStopped\`) it runs again.
- approve: let a Goal task the planner added while the board runs, waiting for approval, run.
- cancel: take a Goal task off the Plan. A Goal task an agent is working on gets a cancel request (\`requested\`: true).
- transfer: move a backlog, ready or blocked \`goalTask\` to the end of \`to\`'s Plan, another conversation of the same project. It keeps its contract and loses its dependencies.
The Plan and its board:
- close: end the Plan without completing it; Goal tasks not done stay blocked.
- start: copy the approval object you reviewed from read_goal_board into change.approval. If plan_outdated, review the board again. Approve a ready Plan and run its board (as Move run; clears stageOnly), or run the board of an executing Plan that does not run yet. When Goal orchestration had stopped it runs again.
- pause / resume: pause the Goal (no new Goal task starts; running ones finish) / resume it (resume without \`goalTask\`).
- restart: run Goal orchestration again after it stopped (\`running.orchestrationStopped\`).
- reverify: run again the verifications of Goal tasks, expected results and the Goal that ended without a result (\`running.unverifiedGoalTasks\`, \`running.unverifiedExpectedResults\`, \`running.unverifiedGoal\`).
- retarget: make the branch checked out in the project now the Goal's target branch; only before any Goal task branch exists.
- wait / unwait: this Goal starts no Goal task until \`goal\`'s Goal (one of \`running.otherGoals\`) merges / stops waiting for it.
- order: put this Goal in front of \`before\`'s Goal in the project's Goal Execution Order, or last with \`before\`: null.
requeue (of a blocked Goal task), approve, restart, retarget, wait and unwait need a board that runs; suspend and resume of a Goal task need it once the Plan executes. Answers the Goal task before and after the change, the other Goal it named and the board after it, or \`{ error }\` with the refusal code (for example board_not_running, goal_task_not_found, conversation_not_found, goal_task_not_blocked, decision_pending, reorder_across_columns, plan_version_conflict, plan_not_executing, transfer_target_invalid, goal_tasks_started).`,
      },
      editGoalBoard,
    ),
    tool(
      "answer_developer_decision",
      {
        input: AnswerDecisionInput,
        annotations: destructiveTool,
        description: `Answer a decision a conversation's Goal board waits on a person for, as a person does on the board; the engine moves the Goal task as the answer says. Name the decision by its \`request\` id from read_goal_board's \`decisions\`, by its Goal task (\`#number\` or id), or \`goal\` for a decision about the whole Goal. \`choice\` is one of the decision's \`choices\`:
- IntegrationConflict (the Goal task's work conflicts with the Goal branch): resolved (a person resolved it in the Goal task's folder; verify again), rework, stop.
- ImpactUnclear (a Goal change may affect the Goal task): continue, replace, stop.
- RetryExhausted (every attempt failed): requeue, stop.
- ProtectedBranchMerge (the Goal would merge into a protected branch): create_pr (only when available), manual_merge.
- MergeConflict (the target branch conflicts with the Goal branch): resolved, stop.
- FileOverlap (another Goal changed the same files and has not merged): wait, proceed.
- SpecVerificationRejected (a decision about the whole Goal: the Goal branch's spec verification, the wiki rule verification or the behavioral tests, rejected it twice in a row; the decision shows the spec summary, the extracted signature and the rejection reason): redesign (rework the Goal's code to meet the spec), update_wiki (change the wiki spec, then verify again). No answer skips the verification.
- GoalMergeReview (a decision about the whole Goal: it passed its verification and stops before merging so a person reviews the Goal merge briefing): merge (unprotected target only), create_pr (protected target, only when available), manual_merge (protected target), rework.
Answer only what the user decided. Answers the decision, the Goal task before and after, and the board, or \`{ error }\`: decision_not_found, choice_invalid (with the \`choices\` it takes), facts_changed (read the board again and ask anew), answer_conflict, request_closed, goal_superseded.`,
      },
      answerDecision,
    ),
    tool(
      "find_memory",
      {
        input: FindMemoryInput,
        annotations: readOnlyTool,
        description: `Search what the engine remembers of a project (earlier conversations, decisions, facts) for a query. Read-only; only that project's memory. Answers matches with their memory node ids, a snippet of each and where they came from; read a whole original with read_evidence. ${findMemoryUse}`,
      },
      findMemory,
    ),
    tool(
      readEvidence.name,
      {
        input: ReadEvidenceInput,
        annotations: readOnlyTool,
        description: `${readEvidence.description} Only memory nodes of the folder's project; another project's memory node is not_found.`,
      },
      readMemoryEvidence,
    ),
    tool(
      traceEvidence.name,
      {
        input: TraceEvidenceInput,
        annotations: readOnlyTool,
        description: `${traceEvidence.description} Only memory nodes of the folder's project; another project's memory node is not_found.`,
      },
      traceMemoryEvidence,
    ),
    tool(
      "list_wiki",
      {
        input: ListWikiInput,
        annotations: readOnlyTool,
        description:
          "List the wiki of the engine project a folder belongs to: its base revision, the domain pages (slug, title, `ruleCount`), non-normative knowledge articles (slug, title, summary), the ADRs (adrId, title, status), `vocabularyEntryCount`, and any memory memoryNodeIds cited by provenance that have recorded corrections/retractions (`challengedProvenance`). Read-only; only that project's wiki. With `conversation`, the view of that conversation's Goal: Base with the Goal's Overlay, `fromOverlay` marking what the Overlay changed; without it, or for a conversation of another project or without a Goal, Base alone. Answers `{ error: project_not_found }` when the folder is in no project. Read one page with read_wiki_page.",
      },
      listWiki,
    ),
    tool(
      "read_wiki_page",
      {
        input: ReadWikiPageInput,
        annotations: readOnlyTool,
        description:
          "Read one wiki page of the folder's project: `kind` domain_page with the page's `slug` (its body and rules), `kind` knowledge_article with the article's `slug` (non-normative background knowledge), or `kind` adr with the ADR's adrId as `slug`. Read-only. `conversation` shows its Goal's Overlay on top of Base as list_wiki does; `fromOverlay` marks a page the Overlay changed. Answers `{ error }`: project_not_found, not_found.",
      },
      readWikiPage,
    ),
    tool(
      "read_vocabulary",
      {
        input: ReadVocabularyInput,
        annotations: readOnlyTool,
        description:
          "Read the folder's project vocabulary: each entry's koreanName, the englishName code uses (null when it has none yet), meaning, forbiddenSynonyms and provenance. `query` keeps the entries whose koreanName or englishName contains it, case aside. Read-only. `conversation` shows its Goal's Overlay on top of Base as list_wiki does; `fromOverlay` marks an entry the Overlay changed. Answers `{ error: project_not_found }` when the folder is in no project.",
      },
      readVocabulary,
    ),
    tool(
      editVocabularySpec.name,
      {
        input: EditVocabularyToolInput,
        // It also removes words.
        annotations: destructiveTool,
        description: editVocabularySpec.description,
      },
      editVocabulary,
    ),
    tool(
      "read_domain_questions",
      {
        input: QuestionsInput,
        annotations: readOnlyTool,
        description:
          "Read domain questions for a conversation's Goal (`conversation`) or across every Goal of a project (`folder`), optionally filtered by `recipientRole` (e.g. PM, PO). Each question has `number` (from 1), questionId, recipientRole, origin, question, context, choices (id, label, experience, buildCost), defaultChoiceId and defaultRationale, `answer` (null until answered; choiceId, note, resolution, suggestedGoal), `effectiveChoiceId` (what the work follows now) and `resolution`. `reconciling` lists the questions whose answer waits for the planner to reconcile the Goal tasks. `bundles` gives one copy-paste text per recipient role (`copyText`) and `allCopyText` all of them. Read-only. Answers `{ error }`: invalid_input, conversation_not_found, project_not_found, goal_missing.",
      },
      readDomainQuestions,
    ),
    tool(
      "answer_domain_question",
      {
        input: AnswerQuestionInput,
        annotations: changingTool,
        description:
          "Record an answer to a Goal domain question, as the user relays it. Name the question by its questionId or `#number` from read_domain_questions; `choiceId` is one of its choices' ids, `note` what they added. Repeating the current choice only updates the note. A changed answer is recorded with a suggested follow-up Goal (unapplied_post_merge) if the Goal or Plan is complete, the Plan is closed, the engine merged the branch, the user chose to merge it themselves, or the engine tried to open a pull request (even if creation failed). This status does not prove a merge occurred. Otherwise the answer applies directly before the board or affected work starts (applied_pre_merge), or the affected Goal tasks wait for the planner to reconcile them (reconciling). Answer only what was decided. Answers the stored answer, or `{ error }`: conversation_not_found, project_not_found, goal_missing, question_not_found, choice_invalid (with the `choices` it takes).",
      },
      answerDomainQuestion,
    ),
    tool(
      "read_goal_merge_briefing",
      {
        input: ConversationOnlyInput,
        annotations: readOnlyTool,
        description:
          "Read a conversation's Goal merge briefing, what a person reviews before the Goal merges: `overlayStatus`, `wikiDiff` (the Overlay against Base: domain pages, rules, ADRs and vocabulary added, modified and removed, with a Korean `summaryMarkdown`), `questions` (implementedDefaults: unanswered ones built with their default; answered; reconcilingCount), `assumptions` (agent assumptions) and `canRelease` (the spec is not a draft and no answer waits to be reconciled). Never a code diff. Read-only. Answers `{ error }`: conversation_not_found, project_not_found, goal_missing.",
      },
      readGoalMergeBriefing,
    ),
    tool(
      "approve_wiki_overlay",
      {
        input: ApproveOverlayInput,
        annotations: changingTool,
        description:
          "Lock or unlock a conversation's Goal spec (its wiki Overlay), as the user decides. `action` approve turns a draft Overlay that sets or deletes at least one page, rule, knowledge article or ADR (vocabulary alone does not count) and has no file paths in its domain layer into approved; an approved one stays approved. A merge whose Goal-level verification failed is verified again. reopen turns an approved Overlay back into draft for edits. Answers `{ action, goalInstanceId, overlayStatus }`, or `{ error }`: conversation_not_found, project_not_found, goal_missing, overlay_not_active (with its `status`), spec_empty, domain_impure.",
      },
      approveWikiOverlay,
    ),
    tool(
      "list_provider_accounts",
      {
        input: ListAccountsInput,
        annotations: readOnlyTool,
        description:
          "List subscription accounts (anthropic, openai), compatible endpoints (openai-compatible), quota, selected models, and each role slot (planner, goalTaskAgent, verifier, skillSelection, improvement) with its `accountMode` (`off`, `follows_selected_model`, `follows_provider_account`, `pinned_account`, `compatible_endpoint`) and `inheritsSelectedAccount`. Pass `provider` to filter to one provider; pass `includeModels: true` to include each signed-in provider's or endpoint's selectable model list. Never a token, apiKey, or credential. Read-only.",
      },
      listProviderAccounts,
    ),
    tool(
      "select_provider_account",
      {
        input: SelectAccountInput,
        annotations: changingTool,
        description:
          "Switch the active account or endpoint of one provider (`anthropic`, `openai`, or `openai-compatible`), without altering any role slot's model or pin: `account` is its id, else its label (case aside). Answers list_provider_accounts for that provider, or `{ error }`: account_ambiguous, account_not_found, or the engine's refusal code.",
      },
      selectProviderAccount,
    ),
    tool(
      "edit_model_selection",
      {
        input: EditModelSelectionInput,
        annotations: changingTool,
        description:
          "Explicitly set or clear one model slot without affecting other roles or SQLite directly: `target` is `default`, `planner`, `goalTaskAgent`, `verifier`, `skillSelection`, `improvement`, or `conversation` (requires `conversation`). Pass `model: { provider, model, reasoningEffort, account? }` (`account` accepts an id or unique label, is required for openai-compatible, and disallowed on `default` for subscription providers — use select_provider_account for subscription switching), or `null` on a role/conversation (turns skillSelection off; resets other roles/conversations to follow the default model).",
      },
      editModelSelection,
    ),
    tool(
      "read_engine_settings",
      {
        input: ReadEngineSettingsInput,
        annotations: readOnlyTool,
        description:
          "Read the engine's global settings across `goals` (concurrency), `memory` (contextStrategy, summaryStartPercent, memorySearch, embedding, modelDownloads, interpretation, conversationImports), `tools` (kagi status without key, image settings), and `improvements` (scan state, and the last scan's reports as repository, report `file` and item titles; read the file for a report's full text). Project order is in list_projects and role slots in list_provider_accounts. Pass `section` to read just one section. Read-only; never returns secrets.",
      },
      readEngineSettings,
    ),
    tool(
      "edit_engine_settings",
      {
        input: EditEngineSettingsInput,
        annotations: changingTool,
        description:
          "Change one global engine setting without editing SQLite or config files. `change.setting`: `concurrency` (`concurrency`: 1..32 or null), `project_order` (`project`, `before`: id/root/unique name or null), `context_strategy` (`contextStrategy`: `summary` keeps a running summary of what long conversations leave out, `memory` asks no model and leaves it to the memory search), `summary_start` (`summaryStartPercent`: 0..50), `memory_search` (`crossProjectMemorySearch?`), `embedding_mode` (`choice`: auto/cpu/gpu), `check_webgpu`, `retry_model_download` (`purpose`: embedding/rerank/gpu-check), `retry_interpretation`, `conversation_imports` (`action`: run/enable/disable/restart/set_interpret, `interpret?`), `kagi` (`enabled`, never accepts a key), `image_generation` (`enabled`), `cross_provider_image` (`mode`: disabled/ask/always), or `improvement_scan` (`action`: start/stop).",
      },
      editEngineSettings,
    ),
    tool(
      "list_projects",
      {
        input: ListProjectsInput,
        annotations: readOnlyTool,
        description:
          "List registered engine projects in the order the Goal Scheduler serves them, each with `id`, `name`, `root`, `order` (its place in that order from 0; absent when the engine has not placed it) and `hidden: true` on an archived one. Read one project's settings with read_project. Pass `folder` to filter to the project owning that path; pass `includeHidden: true` to include archived projects. Read-only.",
      },
      listProjects,
    ),
    tool(
      "read_project",
      {
        input: ReadProjectInput,
        annotations: readOnlyTool,
        description:
          "Read one registered project, named by `project` (its id, or a name no other project shares) or by `folder` (a path in it): `id`, `name`, `root`, `order`, `permissionMode`, `crossProjectMemorySearchExcluded`, `hiddenAt`, `folderMissing`, `protectedBranches` and `goalExecutionOrder`. Archived projects are found too. Read-only.",
      },
      readProject,
    ),
    tool(
      "edit_project",
      {
        input: EditProjectInput,
        annotations: changingTool,
        description:
          'Register a folder as an engine project (`action: "register"`, `folder`) or update an existing project (`action: "update"`, `project` or `folder`, plus any of `permissionMode` ask/auto/full, `crossProjectMemorySearchExcluded`, `hidden`, `protectedBranches`). Refusals include `{ error, reason }` when the engine provides one.',
      },
      editProject,
    ),
    tool(
      "edit_provider_account",
      {
        input: EditProviderAccountInput,
        annotations: { ...destructiveTool, openWorldHint: true },
        description:
          "Manage OpenAI-compatible endpoints and account/endpoint labels without accepting or exposing API keys. `change.action`: `add_endpoint` (`baseUrl`, `label?`), `edit_endpoint` (`endpoint`, `baseUrl` — keeps any stored keychain key), `rename` (`provider`, `account`, `label`), `remove_endpoint` (`endpoint`), `discover_models` (`endpoint`), `write_model` (`endpoint`, `model`), `remove_model` (`endpoint`, `modelId`), or `test_model` (`endpoint`, `modelId`).",
      },
      editProviderAccount,
    ),
    tool(
      "read_subagents",
      {
        input: ReadSubagentsInput,
        annotations: readOnlyTool,
        description:
          "Inspect a Goal conversation's subagents, Goal task worktree folders, and saved transcripts. Without `subagent`, lists subagent statuses (filtered to `goalTask` with its `goalTaskFolder` when `goalTask` is an id or `#number`). With `subagent` (id or unique name), reads its newest `limit` messages (default 50, paged by `before`), summarized tool call states, `activeRun`, and `goalTaskFolder` for board Goal task agents. Read-only.",
      },
      readSubagents,
    ),
    tool(
      "control_memory_batches",
      {
        input: ControlMemoryBatchesInput,
        annotations: changingTool,
        description:
          "Read or control a project's memory batches without touching SQLite. `action`: `status` (default), `start_tracking` (backfill and run provenance/topic tracking; optional `retryFailed`), `stop_tracking`, `start_wiki_drafting` (Memory Batch Wiki Drafting creates a WikiProposal from current memory nodes. It waits in `pendingWikiProposals` for approval or discard. Only approval changes Wiki Base), or `stop_wiki_drafting`. Pass `folder` or `projectId`.",
      },
      controlMemoryBatches,
    ),
    tool(
      "control_conversation",
      {
        input: ControlConversationInput,
        annotations: destructiveTool,
        description:
          "Run a control action on one engine conversation. `command.action`: `answer_approval` (`approvalId`, `approved`), `message_subagent` (`subagent` id or unique name, `text`), `add_queued_message` (`text`, `delivery?`: wake/steer), `read_queued_messages`, `remove_queued_message` (`messageId`), `set_permission_mode` (`permissionMode`: supervised/ask/auto/full or null to inherit project), `read_skills`, `set_disabled_skills` (`disabledSkills`), `rename` (`title` or null), `cancel_run`, or `compact`.",
      },
      controlConversation,
    ),
  ];

  const mcp = createMcpHandler(() => {
    const server = new McpServer({ name: "context-agent", version: release }, { instructions });
    tools.forEach((register) => register(server));
    return server;
  });
  const allowedHosts = localhostAllowedHostnames();
  const allowedOrigins = localhostAllowedOrigins();
  // Promise boundary: the engine's route answers a web Request with a Response.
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
