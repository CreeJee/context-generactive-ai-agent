import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { GoalMergeSettingsRefusalReason, ProtectedBranches } from "../../goal-board/contracts.ts";
import { McpOverview, McpScope, McpToolHint } from "../../mcp/contracts.ts";
import { MemoryNodeKind } from "../../memory/contracts.ts";
import { ListedProject, Project, ProjectPermissionMode } from "../../projects/contracts.ts";
import { ProjectVocabularyCommand } from "../../projects/vocabulary-command.ts";
import { WikiDiff } from "../../goal-board/goal-merge-briefing.ts";
import { AgentAssumption, DomainQuestion } from "../../questions/contracts.ts";
import { SkillCatalog } from "../../skills/contracts.ts";
import {
  ChallengedProvenanceEntry,
  OverlayStatus,
  OverlaySummary,
  VocabularyEntry,
  GoalWikiHistory,
  WikiConflict,
  WikiView,
} from "../../wiki/contracts.ts";
import { ProjectBoard } from "../../goals/contracts.ts";
import { engineRefusalFields, refusalWith, SameSite } from "../refusal.ts";
import { JsonTaggedUnion } from "../../json-tagged-union.ts";

const engineRefusal = refusalWith(engineRefusalFields);

/** A project's settings; one left out stays as it is. */
export const ProjectSettings = Schema.Struct({
  crossProjectMemorySearchExcluded: Schema.optional(Schema.Boolean),
  permissionMode: Schema.optional(ProjectPermissionMode),
  hidden: Schema.optional(Schema.Boolean),
});
export type ProjectSettings = typeof ProjectSettings.Type;

/**
 * - `trust` { scope, name, trusted }: starts that exact configuration; it does not approve any
 *   tool call. Distrusting also forgets the server's OAuth login.
 * - `login` { scope, name, clientName? }: starts an OAuth login; the answer shows where to log in.
 *   A client that registers itself does so under `clientName`, kept for later logins.
 * - `cancelLogin` / `logout` { scope, name }: stops that login, or forgets the stored one.
 * - `toolHint` { scope, name, tool, hint, value }: the user's value for one of a tool's MCP
 *   annotation hints, which wins over the server's; `null` goes back to the server's or the spec's.
 */
const McpCommand = JsonTaggedUnion({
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
type McpCommand = typeof McpCommand.Type;

/**
 * Branches the project's Goals never merge into on their own, and the project's Goals
 * (conversations with Goal state) in the order the scheduler serves them.
 */
export const ProjectBoardSettings = Schema.Struct({
  protectedBranches: ProtectedBranches,
  goalExecutionOrder: Schema.Array(Schema.String),
});
export type ProjectBoardSettings = typeof ProjectBoardSettings.Type;

/**
 * - `SetProtectedBranches`: a finished Goal whose target is one of these asks a person (pull
 *   request or manual merge) instead of merging; an empty list protects none.
 * - `MoveGoal`: the conversation's Goal goes in front of `before`, or last, and the project's
 *   boards look again.
 */
export const ProjectBoardCommand = JsonTaggedUnion({
  SetProtectedBranches: { protectedBranches: ProtectedBranches },
  MoveGoal: { sessionId: Schema.String, before: Schema.NullOr(Schema.String) },
});
export type ProjectBoardCommand = typeof ProjectBoardCommand.Type;

const ProjectDomainQuestion = Schema.Struct({
  goalInstanceId: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  sessionTitle: Schema.NullOr(Schema.String),
  goalStatus: Schema.NullOr(Schema.String),
  savedAt: Schema.String,
  question: DomainQuestion,
});
type ProjectDomainQuestion = typeof ProjectDomainQuestion.Type;

const ProjectAgentAssumption = Schema.Struct({
  goalInstanceId: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  sessionTitle: Schema.NullOr(Schema.String),
  assumption: AgentAssumption,
});
type ProjectAgentAssumption = typeof ProjectAgentAssumption.Type;

const ProjectDomainQuestionBundle = Schema.Struct({
  recipientRole: Schema.String,
  questionIds: Schema.Array(Schema.String),
  copyText: Schema.String,
});
type ProjectDomainQuestionBundle = typeof ProjectDomainQuestionBundle.Type;

const ProjectWikiView = Schema.Struct({
  history: Schema.optionalKey(Schema.Array(GoalWikiHistory)),
  projectId: Schema.String,
  baseRevision: Schema.Int,
  selectedGoalInstanceId: Schema.NullOr(Schema.String),
  overlayStatus: Schema.NullOr(OverlayStatus),
  view: WikiView,
  /** The vocabulary the project's runs read: the wiki's entries and those without an English name. */
  vocabulary: Schema.Array(VocabularyEntry),
  diff: Schema.NullOr(WikiDiff),
  conflicts: Schema.Array(WikiConflict),
  overlays: Schema.Array(OverlaySummary),
  challengedProvenance: Schema.Array(ChallengedProvenanceEntry),
  questions: Schema.Array(ProjectDomainQuestion),
  assumptions: Schema.Array(ProjectAgentAssumption),
  openBundles: Schema.Array(ProjectDomainQuestionBundle),
  openAllCopyText: Schema.String,
  markdownFiles: Schema.Record(Schema.String, Schema.String),
});
type ProjectWikiView = typeof ProjectWikiView.Type;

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
  memoryNodeId: Schema.String,
  projectId: Schema.String,
  projectName: Schema.String,
  fromOtherProject: Schema.Boolean,
  sessionId: Schema.NullOr(Schema.String),
  sessionTitle: Schema.NullOr(Schema.String),
  kind: MemoryNodeKind,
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

const ProjectMemoryView = Schema.Struct({
  projectId: Schema.String,
  query: Schema.String,
  mode: Schema.Literals(["search", "browse"]),
  counts: Schema.Struct({
    totalEntries: Schema.Int,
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
type ProjectMemoryView = typeof ProjectMemoryView.Type;

export const MemoryBatchFailure = Schema.Literals([
  "storage",
  "embedding",
  "model_unavailable",
  "model_unreachable",
  "internal",
]);
export type MemoryBatchFailure = typeof MemoryBatchFailure.Type;

export const ProjectMemoryCoverage = Schema.Struct({
  eligibleStatements: Schema.Int,
  trackedStatements: Schema.Int,
  pendingStatements: Schema.Int,
  unqueuedStatements: Schema.Int,
  failedStatements: Schema.Int,
  unembeddedEntries: Schema.Int,
});
export type ProjectMemoryCoverage = typeof ProjectMemoryCoverage.Type;

export const MemoryTrackingState = JsonTaggedUnion({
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
    reason: MemoryBatchFailure,
    at: Schema.String,
    processed: Schema.Int,
  },
  stopped: {
    at: Schema.String,
    processed: Schema.Int,
  },
});
export type MemoryTrackingState = typeof MemoryTrackingState.Type;

export const WikiDraftingAdded = Schema.Struct({
  domainPages: Schema.Int,
  domainRules: Schema.Int,
  knowledgeArticles: Schema.Int,
  adrs: Schema.Int,
  vocabularyEntries: Schema.Int,
});
export type WikiDraftingAdded = typeof WikiDraftingAdded.Type;

export const WikiDraftingState = JsonTaggedUnion({
  idle: {},
  running: {
    startedAt: Schema.String,
    phase: Schema.Literals(["gathering", "proposing", "saving_proposal"]),
    clustersDone: Schema.Int,
    clustersTotal: Schema.Int,
    entriesPrepared: Schema.Int,
  },
  completed: {
    startedAt: Schema.String,
    completedAt: Schema.String,
    clustersProcessed: Schema.Int,
    added: WikiDraftingAdded,
    skippedImpure: Schema.Int,
    skippedWithoutUserStatement: Schema.Int,
    skippedNonReusableKnowledge: Schema.Int,
  },
  failed: {
    reason: MemoryBatchFailure,
    at: Schema.String,
  },
  stopped: {
    at: Schema.String,
  },
});
export type WikiDraftingState = typeof WikiDraftingState.Type;

const WikiProposal = Schema.Struct({
  proposalId: Schema.String,
  openedAt: Schema.String,
  entryCount: Schema.Int,
});
type WikiProposal = typeof WikiProposal.Type;

export const ProjectMemoryBatchesView = Schema.Struct({
  projectId: Schema.String,
  coverage: ProjectMemoryCoverage,
  tracking: MemoryTrackingState,
  wikiDrafting: WikiDraftingState,
  pendingWikiProposals: Schema.Array(WikiProposal),
});
export type ProjectMemoryBatchesView = typeof ProjectMemoryBatchesView.Type;

export const ProjectMemoryBatchCommand = JsonTaggedUnion({
  start_tracking: { retryFailed: Schema.optional(Schema.Boolean) },
  stop_tracking: {},
  start_wiki_drafting: {},
  stop_wiki_drafting: {},
  approve_wiki_proposal: { proposalId: Schema.String },
  discard_wiki_proposal: { proposalId: Schema.String },
});
export type ProjectMemoryBatchCommand = typeof ProjectMemoryBatchCommand.Type;

const EvidenceExcerpt = Schema.Struct({
  id: Schema.String,
  kind: MemoryNodeKind,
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

const TraceEntrySummary = Schema.Struct({
  id: Schema.String,
  kind: MemoryNodeKind,
  projectId: Schema.String,
  createdAt: Schema.String,
  snippet: Schema.String,
});

const ProjectMemoryNodeDetail = Schema.Struct({
  memoryNodeId: Schema.String,
  kind: MemoryNodeKind,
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
    chain: Schema.Array(TraceEntrySummary),
    challengedBy: Schema.Array(
      Schema.Struct({
        ...TraceEntrySummary.fields,
        relation: Schema.Literals(["corrects", "retracts"]),
        target: Schema.String,
        reason: Schema.NullOr(Schema.String),
      }),
    ),
    unconfirmed: Schema.Array(
      Schema.Struct({
        ...TraceEntrySummary.fields,
        possibleRelation: Schema.Literals(["corrects", "retracts"]),
        target: Schema.String,
        reason: Schema.NullOr(Schema.String),
      }),
    ),
  }),
});
type ProjectMemoryNodeDetail = typeof ProjectMemoryNodeDetail.Type;

/** The project the path names is not registered. */
const UnknownProject = engineRefusal(404, ["project_not_found"]);

/** The wiki proposal to approve or discard is not waiting for a decision. */
const WikiProposalNotPending = engineRefusal(409, ["wiki_proposal_not_pending"]);

/** The user's change to the vocabulary does not fit what it now holds. */
const VocabularyChangeRefused = engineRefusal(409, [
  "vocabulary_entry_not_found",
  "vocabulary_name_taken",
  "vocabulary_entry_changed",
]);

/** The requested memory node does not exist or is outside the caller's memory scope. */
const UnknownMemoryNode = engineRefusal(404, ["memory_node_not_found"]);

/**
 * The directory cannot be a project; `reason` says why: `not_found`, `not_directory`,
 * `overlaps_storage` or `already_registered`.
 */
const ProjectRejected = engineRefusal(422, ["project_rejected"]);

/** A conversation the command names is not there. */
const UnknownSession = engineRefusal(404, ["session_not_found"]);

/** A branch name the scheduler refuses. */
const InvalidBoardSettings = engineRefusal(400, ["invalid_board_settings"]);

/** The Goal Execution Order refused the move; the code is the reason. */
const GoalMergeSettingsRefused = engineRefusal(409, GoalMergeSettingsRefusalReason.literals);

/** Storage failed; the cause stays on the server. */
const BoardStorageFailed = engineRefusal(500, [
  "storage_failed",
  "goal_merge_settings_storage_failed",
  "board_storage_failed",
  "goal_state_storage_failed",
]);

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
     * Registers a directory. File tools and commands may later act inside it, so the path is
     * canonicalized and must not overlap the engine's storage directory.
     */
    HttpApiEndpoint.post("add", "/api/projects", {
      payload: Schema.Struct({ root: Schema.NonEmptyString }),
      success: Project.pipe(HttpApiSchema.status(201)),
      error: ProjectRejected,
    }),
    /**
     * - crossProjectMemorySearchExcluded: this project's memory is not searched from other projects (PRD R08).
     * - permissionMode: `ask` asks before every command that does not only look and every outside write; `auto` lets a classifier decide.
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
     * `<project>/.agents/skills`, and the promoted skills the engine keeps; and folders that could not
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
    /**
     * The vocabulary of the project `folder` belongs to, as the text an agent outside the engine
     * puts in its prompt. Empty when the folder is in no project.
     */
    HttpApiEndpoint.get("vocabulary", "/api/projects/vocabulary", {
      query: { folder: Schema.NonEmptyString },
      success: Schema.Struct({ prompt: Schema.String }),
    }),
    HttpApiEndpoint.get("boardSettings", "/api/projects/:project/board-settings", {
      params: project,
      success: ProjectBoardSettings,
      error: [UnknownProject, BoardStorageFailed],
    }),
    /** Answers the settings as they are after the command. */
    HttpApiEndpoint.post("boardSettingsAction", "/api/projects/:project/board-settings", {
      params: project,
      payload: ProjectBoardCommand,
      success: ProjectBoardSettings,
      error: [
        UnknownProject,
        UnknownSession,
        InvalidBoardSettings,
        GoalMergeSettingsRefused,
        BoardStorageFailed,
      ],
    }),
    /**
     * Every unarchived conversation's Plan as a board, with its column counts; running boards
     * first, then the most recently changed.
     */
    HttpApiEndpoint.get("boards", "/api/projects/:project/boards", {
      params: project,
      success: Schema.Array(ProjectBoard),
      error: [UnknownProject, BoardStorageFailed],
    }),
    /**
     * Project-level LLM Wiki view (`Base` or one Goal Overlay lens), overlay list, challenged
     * memory provenance, aggregated domain questions/assumptions, and markdown projection.
     */
    HttpApiEndpoint.get("wiki", "/api/projects/:project/wiki", {
      params: project,
      query: { goalInstanceId: Schema.optional(Schema.String) },
      success: ProjectWikiView,
      error: [UnknownProject, BoardStorageFailed],
    }),
    /** Adds, changes or removes one word of the project's vocabulary; answers it as it is then. */
    HttpApiEndpoint.post("vocabularyAction", "/api/projects/:project/vocabulary", {
      params: project,
      payload: ProjectVocabularyCommand,
      success: Schema.Array(VocabularyEntry),
      error: [UnknownProject, VocabularyChangeRefused, BoardStorageFailed],
    }),
    /**
     * Browses or searches the project's stored memory edges (knowledge base), with correction and
     * topic summaries for each returned memory node.
     */
    HttpApiEndpoint.get("memory", "/api/projects/:project/memory", {
      params: project,
      query: {
        q: Schema.optional(Schema.String),
        kind: Schema.optional(ProjectMemoryKindFilter),
        topic: Schema.optional(Schema.String),
        beforeSeq: Schema.optional(
          Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
        ),
        crossProject: Schema.optional(Schema.Literals(["0", "1"])),
        challengedOnly: Schema.optional(Schema.Literals(["0", "1"])),
        limit: Schema.optional(Schema.FiniteFromString),
      },
      success: ProjectMemoryView,
      error: [UnknownProject, BoardStorageFailed],
    }),
    /**
     * Exact paginated original evidence and causal correction/provenance trace for one memory node.
     */
    HttpApiEndpoint.get("memoryNode", "/api/projects/:project/memory/:memoryNode", {
      params: { project: Schema.String, memoryNode: Schema.String },
      query: {
        offset: Schema.optional(Schema.FiniteFromString),
        crossProject: Schema.optional(Schema.Literals(["0", "1"])),
      },
      success: ProjectMemoryNodeDetail,
      error: [UnknownProject, UnknownMemoryNode, BoardStorageFailed],
    }),
    /**
     * Per-project memory batches: coverage, provenance tracking, and wiki proposal generation.
     */
    HttpApiEndpoint.get("memoryBatches", "/api/projects/:project/memory-batches", {
      params: project,
      success: ProjectMemoryBatchesView,
      error: [UnknownProject, BoardStorageFailed],
    }),
    /**
     * Starts or stops the project's provenance batch tracking or wiki proposal job.
     */
    HttpApiEndpoint.post("memoryBatchAction", "/api/projects/:project/memory-batches", {
      params: project,
      payload: ProjectMemoryBatchCommand,
      success: ProjectMemoryBatchesView,
      error: [UnknownProject, WikiProposalNotPending, BoardStorageFailed],
    }),
  )
  .middleware(SameSite) {}
