import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { WaitingApproval } from "../../approvals/waiting-approvals.ts";
import { AgentScope, ExternalAgentsOverview } from "../../external-agents/contracts.ts";
import { DecisionInboxItem, ProtectedBranches } from "../../kanban/contracts.ts";
import { McpOverview, McpScope, McpToolHint } from "../../mcp/contracts.ts";
import { NodeKind } from "../../memory/contracts.ts";
import {
  FolderPick,
  ListedProject,
  Project,
  ProjectPermissionMode,
} from "../../projects/contracts.ts";
import { WikiDiff } from "../../questions/briefing.ts";
import { AgentAssumption, StakeholderQuestion } from "../../questions/contracts.ts";
import { SkillCatalog } from "../../skills/contracts.ts";
import { OverlayStatus, WikiConflict, WikiView } from "../../wiki/contracts.ts";
import { ProjectBoard } from "../../workflow/contracts.ts";
import { appRefusalFields, refusalWith, SameSite } from "../refusal.ts";
import { JsonTaggedUnion } from "../../json-tagged-union.ts";

const appRefusal = refusalWith(appRefusalFields);

/** A project's settings; one left out stays as it is. */
export const ProjectSettings = Schema.Struct({
  crossRecallExcluded: Schema.optional(Schema.Boolean),
  permissionMode: Schema.optional(ProjectPermissionMode),
  hidden: Schema.optional(Schema.Boolean),
});
export type ProjectSettings = typeof ProjectSettings.Type;

/**
 * - `trust` { scope, name, trusted }: allow (or stop) starting that exact configuration.
 * - `reconnect` { name }: after automatic reconnecting gave up, try again.
 */
export const ExternalAgentCommand = JsonTaggedUnion({
  trust: { scope: AgentScope, name: Schema.NonEmptyString, trusted: Schema.Boolean },
  reconnect: { name: Schema.NonEmptyString },
});
export type ExternalAgentCommand = typeof ExternalAgentCommand.Type;

/**
 * - `trust` { scope, name, trusted }: starts that exact configuration; it does not approve any
 *   tool call. Distrusting also forgets the server's OAuth login.
 * - `login` { scope, name, clientName? }: starts an OAuth login; the answer shows where to log in.
 *   A client that registers itself does so under `clientName`, kept for later logins.
 * - `cancelLogin` / `logout` { scope, name }: stops that login, or forgets the stored one.
 * - `toolHint` { scope, name, tool, hint, value }: the user's value for one of a tool's MCP
 *   annotation hints, which wins over the server's; `null` goes back to the server's or the spec's.
 */
export const McpCommand = JsonTaggedUnion({
  trust: { scope: McpScope, name: Schema.NonEmptyString, trusted: Schema.Boolean },
  login: {
    scope: McpScope,
    name: Schema.NonEmptyString,
    clientName: Schema.optionalKey(Schema.Trim.pipe(Schema.check(Schema.isNonEmpty()))),
  },
  cancelLogin: { scope: McpScope, name: Schema.NonEmptyString },
  logout: { scope: McpScope, name: Schema.NonEmptyString },
  toolHint: {
    scope: McpScope,
    name: Schema.NonEmptyString,
    tool: Schema.NonEmptyString,
    hint: McpToolHint,
    value: Schema.NullOr(Schema.Boolean),
  },
});
export type McpCommand = typeof McpCommand.Type;

/**
 * Branches the project's Goals never merge into on their own, and the project's Goals
 * (conversations with workflow state) in the order the scheduler serves them.
 */
export const ProjectKanbanSettings = Schema.Struct({
  protectedBranches: ProtectedBranches,
  goalOrder: Schema.Array(Schema.String),
});
export type ProjectKanbanSettings = typeof ProjectKanbanSettings.Type;

/**
 * - `SetProtectedBranches`: a finished Goal whose target is one of these asks a person (pull
 *   request or manual merge) instead of merging; an empty list protects none.
 * - `MoveGoal`: the conversation's Goal goes in front of `before`, or last, and the project's
 *   boards look again.
 */
export const ProjectKanbanCommand = JsonTaggedUnion({
  SetProtectedBranches: { protectedBranches: ProtectedBranches },
  MoveGoal: { sessionId: Schema.String, before: Schema.NullOr(Schema.String) },
});
export type ProjectKanbanCommand = typeof ProjectKanbanCommand.Type;

export const ProjectOverlaySummary = Schema.Struct({
  goalInstanceId: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  sessionTitle: Schema.NullOr(Schema.String),
  status: OverlayStatus,
  baseRevisionAtOpen: Schema.Int,
  openedAt: Schema.String,
  promotedRevision: Schema.NullOr(Schema.Int),
  entryCount: Schema.Int,
  conflictCount: Schema.Int,
});
export type ProjectOverlaySummary = typeof ProjectOverlaySummary.Type;

export const ChallengedProvenanceNode = Schema.Struct({
  nodeId: Schema.String,
  appliedCount: Schema.Int,
  unconfirmedCount: Schema.Int,
  latestReason: Schema.NullOr(Schema.String),
  latestChallengingNodeId: Schema.NullOr(Schema.String),
});
export type ChallengedProvenanceNode = typeof ChallengedProvenanceNode.Type;

export const ProjectStakeholderQuestion = Schema.Struct({
  goalInstanceId: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  sessionTitle: Schema.NullOr(Schema.String),
  goalStatus: Schema.NullOr(Schema.String),
  savedAt: Schema.String,
  question: StakeholderQuestion,
});
export type ProjectStakeholderQuestion = typeof ProjectStakeholderQuestion.Type;

export const ProjectAgentAssumption = Schema.Struct({
  goalInstanceId: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  sessionTitle: Schema.NullOr(Schema.String),
  assumption: AgentAssumption,
});
export type ProjectAgentAssumption = typeof ProjectAgentAssumption.Type;

export const ProjectQuestionBundle = Schema.Struct({
  recipientRole: Schema.String,
  questionIds: Schema.Array(Schema.String),
  copyText: Schema.String,
});
export type ProjectQuestionBundle = typeof ProjectQuestionBundle.Type;

export const ProjectWikiView = Schema.Struct({
  projectId: Schema.String,
  baseRevision: Schema.Int,
  selectedGoalInstanceId: Schema.NullOr(Schema.String),
  overlayStatus: Schema.NullOr(OverlayStatus),
  view: WikiView,
  diff: Schema.NullOr(WikiDiff),
  conflicts: Schema.Array(WikiConflict),
  overlays: Schema.Array(ProjectOverlaySummary),
  challengedProvenance: Schema.Array(ChallengedProvenanceNode),
  questions: Schema.Array(ProjectStakeholderQuestion),
  assumptions: Schema.Array(ProjectAgentAssumption),
  openBundles: Schema.Array(ProjectQuestionBundle),
  openAllCopyText: Schema.String,
  markdownFiles: Schema.Record(Schema.String, Schema.String),
});
export type ProjectWikiView = typeof ProjectWikiView.Type;

export const ProjectMemoryKindFilter = Schema.Literals([
  "curated",
  "all",
  "topic",
  "note",
  "statement",
  "plan",
  "observation",
]);
export type ProjectMemoryKindFilter = typeof ProjectMemoryKindFilter.Type;

export const ProjectTopicSummary = Schema.Struct({
  topicId: Schema.String,
  label: Schema.String,
  linkedCount: Schema.Int,
});
export type ProjectTopicSummary = typeof ProjectTopicSummary.Type;

export const ProjectMemoryItem = Schema.Struct({
  nodeId: Schema.String,
  projectId: Schema.String,
  projectName: Schema.String,
  fromOtherProject: Schema.Boolean,
  sessionId: Schema.NullOr(Schema.String),
  sessionTitle: Schema.NullOr(Schema.String),
  kind: NodeKind,
  isNote: Schema.Boolean,
  createdAt: Schema.String,
  snippet: Schema.String,
  matchedSpan: Schema.NullOr(Schema.Struct({ offset: Schema.Int, length: Schema.Int })),
  score: Schema.NullOr(Schema.Finite),
  latest: Schema.Literals(["unchanged", "superseded", "branched"]),
  supersededBy: Schema.Array(Schema.String),
  unconfirmedChallenges: Schema.Array(Schema.String),
  topics: Schema.Array(Schema.String),
});
export type ProjectMemoryItem = typeof ProjectMemoryItem.Type;

export const ProjectMemoryView = Schema.Struct({
  projectId: Schema.String,
  query: Schema.String,
  mode: Schema.Literals(["search", "browse"]),
  counts: Schema.Struct({
    totalNodes: Schema.Int,
    topicCount: Schema.Int,
    noteCount: Schema.Int,
    planCount: Schema.Int,
    challengedCount: Schema.Int,
  }),
  topTopics: Schema.Array(ProjectTopicSummary),
  activeTopic: Schema.NullOr(Schema.String),
  hasMore: Schema.Boolean,
  nextBeforeSeq: Schema.NullOr(Schema.Int),
  items: Schema.Array(ProjectMemoryItem),
});
export type ProjectMemoryView = typeof ProjectMemoryView.Type;

export const KnowledgeJobFailure = Schema.Literals([
  "storage",
  "embedding",
  "model_unavailable",
  "model_unreachable",
  "internal",
]);
export type KnowledgeJobFailure = typeof KnowledgeJobFailure.Type;

export const ProjectKnowledgeCoverage = Schema.Struct({
  eligibleStatements: Schema.Int,
  trackedStatements: Schema.Int,
  pendingStatements: Schema.Int,
  unqueuedStatements: Schema.Int,
  failedStatements: Schema.Int,
  unembeddedNodes: Schema.Int,
});
export type ProjectKnowledgeCoverage = typeof ProjectKnowledgeCoverage.Type;

export const KnowledgeTrackingState = JsonTaggedUnion({
  idle: {},
  running: {
    startedAt: Schema.String,
    phase: Schema.Literals(["indexing", "interpreting"]),
    done: Schema.Int,
    total: Schema.Int,
    topicsAdded: Schema.Int,
    correctionsAdded: Schema.Int,
    failedInRun: Schema.Int,
  },
  completed: {
    startedAt: Schema.String,
    completedAt: Schema.String,
    processed: Schema.Int,
    topicsAdded: Schema.Int,
    correctionsAdded: Schema.Int,
    failedInRun: Schema.Int,
  },
  failed: {
    reason: KnowledgeJobFailure,
    at: Schema.String,
    processed: Schema.Int,
  },
  stopped: {
    at: Schema.String,
    processed: Schema.Int,
  },
});
export type KnowledgeTrackingState = typeof KnowledgeTrackingState.Type;

export const WikiCompileAdded = Schema.Struct({
  domainPages: Schema.Int,
  domainRules: Schema.Int,
  knowledgeArticles: Schema.Int,
  adrs: Schema.Int,
  glossaryTerms: Schema.Int,
});
export type WikiCompileAdded = typeof WikiCompileAdded.Type;

export const WikiCompileState = JsonTaggedUnion({
  idle: {},
  running: {
    startedAt: Schema.String,
    phase: Schema.Literals(["gathering", "distilling", "promoting"]),
    clustersDone: Schema.Int,
    clustersTotal: Schema.Int,
    entriesPrepared: Schema.Int,
  },
  completed: {
    startedAt: Schema.String,
    completedAt: Schema.String,
    /** Always null since the job stopped promoting by itself; kept for clients that read it. */
    promotedRevision: Schema.NullOr(Schema.Int),
    /** The Overlay that holds what the run proposes, waiting for a person; null when it proposes nothing. */
    proposalId: Schema.optional(Schema.NullOr(Schema.String)),
    clustersProcessed: Schema.Int,
    /** What the proposal holds, not what Base gained. */
    added: WikiCompileAdded,
    skippedImpure: Schema.Int,
    /** Pages, rules, terms and ADRs left out because no user statement backs them. */
    skippedUnbacked: Schema.optional(Schema.Int),
    /** Knowledge articles left out because they record one event, not reusable knowledge. */
    skippedEvents: Schema.optional(Schema.Int),
  },
  failed: {
    reason: KnowledgeJobFailure,
    at: Schema.String,
  },
  stopped: {
    at: Schema.String,
  },
});
export type WikiCompileState = typeof WikiCompileState.Type;

/** What a wiki compilation proposes and a person has not decided on yet. */
export const WikiProposal = Schema.Struct({
  proposalId: Schema.String,
  openedAt: Schema.String,
  entryCount: Schema.Int,
});
export type WikiProposal = typeof WikiProposal.Type;

export const ProjectKnowledgeJobsView = Schema.Struct({
  projectId: Schema.String,
  coverage: ProjectKnowledgeCoverage,
  tracking: KnowledgeTrackingState,
  wikiCompilation: WikiCompileState,
  /** Read from storage, so a proposal outlives the app's restart. */
  wikiProposals: Schema.optional(Schema.Array(WikiProposal)),
});
export type ProjectKnowledgeJobsView = typeof ProjectKnowledgeJobsView.Type;

export const ProjectKnowledgeJobCommand = JsonTaggedUnion({
  start_tracking: { retryFailed: Schema.optional(Schema.Boolean) },
  stop_tracking: {},
  start_wiki: {},
  stop_wiki: {},
  /** Puts a compilation's proposal into Base, as the person decided. */
  approve_wiki_proposal: { proposalId: Schema.String },
  /** Drops a compilation's proposal; Base stays. */
  discard_wiki_proposal: { proposalId: Schema.String },
});
export type ProjectKnowledgeJobCommand = typeof ProjectKnowledgeJobCommand.Type;

const EvidenceExcerpt = Schema.Struct({
  id: Schema.String,
  kind: NodeKind,
  projectId: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  recordedAt: Schema.String,
  text: Schema.String,
  nextOffset: Schema.NullOr(Schema.Int),
  length: Schema.Int,
});

const EvidenceChangeItem = Schema.Struct({
  source: EvidenceExcerpt,
  targetId: Schema.String,
  relation: Schema.Literals(["corrects", "retracts"]),
  status: Schema.Literals(["applied", "unconfirmed"]),
});

const TraceNodeSummary = Schema.Struct({
  id: Schema.String,
  kind: NodeKind,
  projectId: Schema.String,
  createdAt: Schema.String,
  snippet: Schema.String,
});

export const ProjectMemoryNodeDetail = Schema.Struct({
  nodeId: Schema.String,
  kind: NodeKind,
  createdAt: Schema.String,
  projectId: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  text: Schema.String,
  offset: Schema.Int,
  endOffset: Schema.Int,
  totalChars: Schema.Int,
  hasMore: Schema.Boolean,
  nextOffset: Schema.NullOr(Schema.Int),
  assessment: Schema.Literals([
    "untraced",
    "recorded_change",
    "context_changed",
    "unresolved",
    "no_recorded_change",
  ]),
  hasUnconfirmedChanges: Schema.Boolean,
  provenanceScopeLimited: Schema.Boolean,
  provenance: Schema.Array(EvidenceExcerpt),
  changes: Schema.Array(EvidenceChangeItem),
  trace: Schema.Struct({
    chain: Schema.Array(TraceNodeSummary),
    challengedBy: Schema.Array(
      Schema.Struct({
        ...TraceNodeSummary.fields,
        relation: Schema.Literals(["corrects", "retracts"]),
        target: Schema.String,
        reason: Schema.NullOr(Schema.String),
      }),
    ),
    unconfirmed: Schema.Array(
      Schema.Struct({
        ...TraceNodeSummary.fields,
        possibleRelation: Schema.Literals(["corrects", "retracts"]),
        target: Schema.String,
        reason: Schema.NullOr(Schema.String),
      }),
    ),
  }),
});
export type ProjectMemoryNodeDetail = typeof ProjectMemoryNodeDetail.Type;

/** The project the path names is not registered. */
const UnknownProject = appRefusal(404, ["project_not_found"]);

/** The requested memory node does not exist or is outside the caller's recall scope. */
const UnknownMemoryNode = appRefusal(404, ["memory_node_not_found"]);

/**
 * The directory cannot be a project; `reason` says why: `not_found`, `not_directory`,
 * `overlaps_storage` or `already_registered`.
 */
const ProjectRejected = appRefusal(422, ["project_rejected"]);

/** A conversation the command names is not there. */
const UnknownSession = appRefusal(404, ["session_not_found"]);

/** A branch name the scheduler refuses. */
const InvalidKanbanSettings = appRefusal(400, ["invalid_kanban_settings"]);

/** The Goal order refused the move; the code is the reason. */
const GoalScheduleRefused = appRefusal(409, [
  "goal_missing",
  "self_dependency",
  "other_project",
  "dependency_cycle",
]);

/** Storage failed; the cause stays on the server. */
const KanbanStorageFailed = appRefusal(500, [
  "storage_failed",
  "schedule_storage_failed",
  "kanban_storage_failed",
  "workflow_storage_failed",
]);

/** Every refusal of the group, for `appRefusalStatus`. */
export const projectsRefusals = [
  UnknownProject,
  UnknownMemoryNode,
  ProjectRejected,
  UnknownSession,
  InvalidKanbanSettings,
  GoalScheduleRefused,
  KanbanStorageFailed,
];

const project = { project: Schema.String };

/** Registered projects and what each one configures (`/api/projects/*`). */
export class ProjectsGroup extends HttpApiGroup.make("projects")
  .add(
    /**
     * Registered project roots; `?hidden=1` lists the archived ones instead. Each says whether its
     * folder is gone (one check per project per list), so the page can offer to archive it.
     */
    HttpApiEndpoint.get("list", "/api/projects", {
      query: { hidden: Schema.optional(Schema.Literal("1")) },
      success: Schema.Array(ListedProject),
    }),
    /**
     * Registers a directory. File tools and code skills may later act inside it, so the path is
     * canonicalized and must not overlap the app's storage directory.
     */
    HttpApiEndpoint.post("add", "/api/projects", {
      payload: Schema.Struct({ root: Schema.NonEmptyString }),
      success: Project.pipe(HttpApiSchema.status(201)),
      error: ProjectRejected,
    }),
    /**
     * Opens the host's folder dialog and answers the chosen folder, `cancelled`, or `unavailable`
     * when this host has no dialog. Nothing is registered; the page adds the answer through `add`.
     */
    HttpApiEndpoint.post("pick", "/api/projects/pick", { success: FolderPick }),
    /**
     * - crossRecallExcluded: this project's memory is not searched from other projects (PRD R08).
     * - permissionMode: `ask` asks before every code skill save or outside write; `auto` lets a classifier decide.
     * - hidden: take it out of the sidebar. Its sessions, memory and search are untouched, and
     *   adding the same folder again brings it back.
     */
    HttpApiEndpoint.post("update", "/api/projects/:project", {
      params: project,
      payload: ProjectSettings,
      success: Project,
      error: UnknownProject,
    }),
    /**
     * External ACP agents from `<storage>/agents.json` and `<project>/.agents/agents.json`, with
     * trust and connection state. Environment values are hidden.
     */
    HttpApiEndpoint.get("agents", "/api/projects/:project/agents", {
      params: project,
      success: ExternalAgentsOverview,
      error: UnknownProject,
    }),
    /** R17 */
    HttpApiEndpoint.post("agentAction", "/api/projects/:project/agents", {
      params: project,
      payload: ExternalAgentCommand,
      success: ExternalAgentsOverview,
      error: UnknownProject,
    }),
    /**
     * MCP servers from `<storage>/mcp.json` and `<project>/.mcp.json`, with whether each is
     * trusted and running. Environment and header values are never included.
     */
    HttpApiEndpoint.get("mcp", "/api/projects/:project/mcp", {
      params: project,
      success: McpOverview,
      error: UnknownProject,
    }),
    /** R18 */
    HttpApiEndpoint.post("mcpAction", "/api/projects/:project/mcp", {
      params: project,
      payload: McpCommand,
      success: McpOverview,
      error: UnknownProject,
    }),
    /**
     * Skills that conversations in this project can use: from `~/.agents/skills`, the committed
     * `<project>/.agents/skills`, and the promoted skills the app keeps; and folders that could not
     * be read as skills.
     */
    HttpApiEndpoint.get("skills", "/api/projects/:project/skills", {
      params: project,
      success: SkillCatalog,
      error: UnknownProject,
    }),
    /**
     * The skills a conversation started in `folder` would offer, as an editor's skill menu lists
     * them before it starts one: those of the project registered at the folder, or at the
     * repository whose worktree it is, with the folder's own committed skill folders. A folder no
     * project is registered for lists the built-in skills, the user's and its own.
     */
    HttpApiEndpoint.get("folderSkills", "/api/projects/skills", {
      query: { folder: Schema.NonEmptyString },
      success: SkillCatalog,
    }),
    HttpApiEndpoint.get("kanban", "/api/projects/:project/kanban", {
      params: project,
      success: ProjectKanbanSettings,
      error: [UnknownProject, KanbanStorageFailed],
    }),
    /** Answers the settings as they are after the command. */
    HttpApiEndpoint.post("kanbanAction", "/api/projects/:project/kanban", {
      params: project,
      payload: ProjectKanbanCommand,
      success: ProjectKanbanSettings,
      error: [
        UnknownProject,
        UnknownSession,
        InvalidKanbanSettings,
        GoalScheduleRefused,
        KanbanStorageFailed,
      ],
    }),
    /**
     * Every unarchived conversation's Plan as a board, with its column counts; running boards
     * first, then the most recently changed.
     */
    HttpApiEndpoint.get("boards", "/api/projects/:project/boards", {
      params: project,
      success: Schema.Array(ProjectBoard),
      error: [UnknownProject, KanbanStorageFailed],
    }),
    /**
     * The project's unarchived conversations whose run is producing an answer now. A run's start
     * and end are published as the session's `run-state`.
     */
    HttpApiEndpoint.get("running", "/api/projects/:project/running", {
      params: project,
      success: Schema.Array(Schema.String),
      error: [UnknownProject],
    }),
    /**
     * The project inbox: every unanswered card decision across its conversations and their
     * current Goals, oldest first.
     */
    HttpApiEndpoint.get("decisions", "/api/projects/:project/decisions", {
      params: project,
      success: Schema.Array(DecisionInboxItem),
      error: [UnknownProject, KanbanStorageFailed],
    }),
    /**
     * The tool approvals and the Plans that wait for the user's approval in the project's
     * unarchived conversations, oldest first. A run stopping on an approval is published as its
     * session's `run-state`, a relayed request as `relayed-approvals`. A Plan's approval and a
     * run's end are published as `run-state` too.
     */
    HttpApiEndpoint.get("approvals", "/api/projects/:project/approvals", {
      params: project,
      success: Schema.Array(WaitingApproval),
      error: [UnknownProject],
    }),
    /**
     * Project-level LLM Wiki view (`Base` or one Goal Overlay lens), overlay list, challenged
     * memory provenance, aggregated stakeholder questions/assumptions, and markdown projection.
     */
    HttpApiEndpoint.get("wiki", "/api/projects/:project/wiki", {
      params: project,
      query: { goalInstanceId: Schema.optional(Schema.String) },
      success: ProjectWikiView,
      error: [UnknownProject, KanbanStorageFailed],
    }),
    /**
     * Browses or searches the project's stored memory graph (knowledge base), with correction and
     * topic summaries for each returned node.
     */
    HttpApiEndpoint.get("memory", "/api/projects/:project/memory", {
      params: project,
      query: {
        q: Schema.optional(Schema.String),
        kind: Schema.optional(ProjectMemoryKindFilter),
        topic: Schema.optional(Schema.String),
        beforeSeq: Schema.optional(Schema.FiniteFromString),
        crossProject: Schema.optional(Schema.Literals(["0", "1"])),
        challengedOnly: Schema.optional(Schema.Literals(["0", "1"])),
        limit: Schema.optional(Schema.FiniteFromString),
      },
      success: ProjectMemoryView,
      error: [UnknownProject, KanbanStorageFailed],
    }),
    /**
     * Exact paginated original evidence and causal correction/provenance trace for one memory node.
     */
    HttpApiEndpoint.get("memoryNode", "/api/projects/:project/memory/:node", {
      params: { project: Schema.String, node: Schema.String },
      query: {
        offset: Schema.optional(Schema.FiniteFromString),
        crossProject: Schema.optional(Schema.Literals(["0", "1"])),
      },
      success: ProjectMemoryNodeDetail,
      error: [UnknownProject, UnknownMemoryNode, KanbanStorageFailed],
    }),
    /**
     * Per-project knowledge base batch jobs: coverage, provenance tracking, and LLM Wiki compilation.
     */
    HttpApiEndpoint.get("knowledgeJobs", "/api/projects/:project/knowledge-jobs", {
      params: project,
      success: ProjectKnowledgeJobsView,
      error: [UnknownProject, KanbanStorageFailed],
    }),
    /**
     * Starts or stops the project's provenance batch tracking or LLM Wiki compilation job.
     */
    HttpApiEndpoint.post("knowledgeJobAction", "/api/projects/:project/knowledge-jobs", {
      params: project,
      payload: ProjectKnowledgeJobCommand,
      success: ProjectKnowledgeJobsView,
      error: [UnknownProject, KanbanStorageFailed],
    }),
  )
  .middleware(SameSite) {}
