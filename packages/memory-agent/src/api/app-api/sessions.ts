import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { CancelResult, CompactResult, SessionRunState } from "../../agent/run-state.ts";
import { RelayedApprovalView } from "../../approvals/relayed-state.ts";
import {
  CardFolderView,
  DecisionAnswer,
  DeveloperDecisionRequest,
  KanbanBoardView,
  KanbanStarted,
} from "../../kanban/contracts.ts";
import { EditorMcpServer, EditorMcpServerView } from "../../mcp/contracts.ts";
import { PermissionMode } from "../../projects/contracts.ts";
import { ModelSelection } from "../../providers/contracts.ts";
import {
  QueuedMessage,
  QueueEditRequest,
  QueueRequest,
  QueueSnapshot,
} from "../../queue/queue-state.ts";
import { Session } from "../../sessions/contracts.ts";
import { SkillCatalog } from "../../skills/contracts.ts";
import { WaitingNotifications } from "../../sessions/waiting-notifications.ts";
import {
  SubagentMessageSent,
  SubagentStatusView,
  SubagentView,
} from "../../subagents/subagent-state.ts";
import {
  BoardEdit,
  BoardEditApplied,
  BoardEditRequested,
  BoardIntent,
  BoardView,
  WorkflowAction,
  WorkflowMove,
  WorkflowState,
} from "../../workflow/contracts.ts";
import { LifecycleResult } from "../../work-trace/contracts.ts";
import { PlanDependencyIssue } from "../../workflow/plan-schedule.ts";
import { UnknownStepOutcome } from "../../workflow/step-outcomes.ts";
import { ChatMessage, ChatSnapshot, PageSize, RunEvents } from "../chat-api.ts";
import { appRefusalFields, refusalWith, SameSite } from "../refusal.ts";
import {
  ApprovalRequired,
  ExecutionFailed,
  GeneratedImage,
  GenerateImage,
  RouteUnavailable,
} from "./media.ts";
import {
  ModelListFailed,
  ModelUnavailable,
  ProviderUnavailable,
  SelectedProviderUnavailable,
} from "./providers.ts";
import { JsonTaggedUnion } from "../../json-tagged-union.ts";
import { PreReleaseBriefingView, WikiDiff } from "../../questions/briefing.ts";
import { QuestionAnswer, DomainQuestion } from "../../questions/contracts.ts";
import { OverlayStatus, WikiConflict, WikiView } from "../../wiki/contracts.ts";

const appRefusal = refusalWith(appRefusalFields);

/** A conversation to start in a project, with the app's model or a trusted external agent. */
export const CreateSession = Schema.Struct({
  projectId: Schema.NonEmptyString,
  title: Schema.optional(Schema.NullOr(Schema.String)),
  /** Talk directly to this trusted external ACP agent instead of the app's model. */
  agent: Schema.optional(Schema.NullOr(Schema.NonEmptyString)),
  /**
   * The model it starts on, checked before anything is created; left out, it starts on the app's
   * selected model.
   */
  model: Schema.optional(ModelSelection),
  /** Its own permission mode; left out, it follows its project's. */
  permissionMode: Schema.optional(PermissionMode),
  /**
   * The folder its runs and its Goal work in, as an absolute path: a git worktree of the project's
   * repository, such as an editor thread's own checkout. Left out, or the project's own folder, it
   * works in the project's folder. Any other folder is refused with `worktree_rejected`.
   */
  worktreePath: Schema.optional(Schema.NonEmptyString),
});
export type CreateSession = typeof CreateSession.Type;

/**
 * A new conversation with this one's messages through a chosen message: the run that message
 * belongs to, to its end. Its Goal, cards and queue stay with this conversation.
 */
export const ForkSession = Schema.Struct({
  /** A message of the conversation, by id; left out, the whole conversation is copied. */
  throughMessageId: Schema.optional(Schema.NonEmptyString),
  /**
   * The folder its runs work in, as `CreateSession` takes it; left out, where this conversation's
   * runs work.
   */
  worktreePath: Schema.optional(Schema.NonEmptyString),
});
export type ForkSession = typeof ForkSession.Type;

/** A person's answer to a card's decision, for the facts they saw. */
export const DecisionAnswerInput = Schema.Struct({
  goalInstanceId: Schema.String,
  cardId: Schema.String,
  /** The facts the person saw; the request's latest are answered only. */
  factsSeq: Schema.Int,
  answer: DecisionAnswer,
});
export type DecisionAnswerInput = typeof DecisionAnswerInput.Type;

/** The conversation's Goal wiki: its effective view, what its Overlay changes and its conflicts. */
export const SessionWikiView = Schema.Struct({
  goalInstanceId: Schema.String,
  overlayStatus: Schema.NullOr(OverlayStatus),
  view: WikiView,
  diff: WikiDiff,
  conflicts: Schema.Array(WikiConflict),
});
export type SessionWikiView = typeof SessionWikiView.Type;

/** A person locks the Goal's spec (Checkpoint ①) or opens it again. */
export const WikiCommand = JsonTaggedUnion({ ApproveOverlay: {}, ReopenOverlay: {} });
export type WikiCommand = typeof WikiCommand.Type;

/** The Overlay's status after a wiki command; null when the Goal has no Overlay. */
export const WikiCommandResult = Schema.Struct({ overlayStatus: Schema.NullOr(OverlayStatus) });
export type WikiCommandResult = typeof WikiCommandResult.Type;

/** One recipient role's questions as copy-paste text. */
export const QuestionBundleView = Schema.Struct({
  recipientRole: Schema.String,
  questionIds: Schema.Array(Schema.String),
  copyText: Schema.String,
});

/** The Goal's domain questions with their answers, bundles and all their copy text. */
export const SessionQuestionsView = Schema.Struct({
  goalInstanceId: Schema.String,
  questions: Schema.Array(DomainQuestion),
  reconcilingCount: Schema.Int,
  bundles: Schema.Array(QuestionBundleView),
  allCopyText: Schema.String,
});
export type SessionQuestionsView = typeof SessionQuestionsView.Type;

/** The answer to one domain question, as a person enters it. */
export const QuestionAnswerRequest = Schema.Struct({
  choiceId: Schema.String,
  note: Schema.optional(Schema.String),
});
export type QuestionAnswerRequest = typeof QuestionAnswerRequest.Type;

/** The board's own commands; a `BoardIntent` is what a person meant by dragging a card. */
export const KanbanCommand = JsonTaggedUnion({
  /** Runs the executing Plan as a kanban board. */
  Start: {},
  /** Runs the board's loop again after it stopped on exhausted retries or a defect. */
  RestartLoop: {},
  /** The Goals this Goal waits for; an empty list lifts the wait. */
  SetDependencies: { dependsOn: Schema.Array(Schema.String) },
  /** Targets the branch checked out in the project now, before the Goal has work of its own. */
  Retarget: {},
  /** Checks again the card, outcome, and Goal checks whose last check ended without a verdict. */
  RecheckChecks: {},
  /** Legacy 0.11.4 wire alias for RecheckChecks. */
  RecheckOutcomes: {},
});
export type KanbanCommand = typeof KanbanCommand.Type;

/** Whether the session's Goal runs as a kanban board, and what its loop knows about the cards. */
export const KanbanView = Schema.Union([
  Schema.Struct({ active: Schema.Literal(false) }),
  Schema.Struct({ active: Schema.Literal(true), ...KanbanBoardView.fields }),
]);
export type KanbanView = typeof KanbanView.Type;

/** The board's loop runs again. */
export const KanbanLoopRestarted = Schema.Struct({ restarted: Schema.Literal(true) });

/** The board checks its unjudged outcomes again. */
export const KanbanOutcomesRechecked = Schema.Struct({ rechecked: Schema.Literal(true) });

/** The Goals the board's Goal now waits for. */
export const GoalDependencies = Schema.Struct({ dependsOn: Schema.Array(Schema.String) });

/** The board's new target branch, and the commit its Goal branch now starts from. */
export const GoalRetargeted = Schema.Struct({
  targetBranch: Schema.String,
  goalHead: Schema.String,
});

/**
 * One subagent and a page of its saved conversation, as the chat shows it. `older` is the cursor
 * of the page before, or null at the conversation's start. `activeRun` is its run still going,
 * which `subagentRunEvents` follows: the step in progress is not in the saved messages yet.
 */
export const SubagentTranscript = Schema.Struct({
  subagent: SubagentView,
  messages: Schema.Array(ChatMessage),
  older: Schema.NullOr(Schema.String),
  activeRun: ChatSnapshot.fields.activeRun,
});
export type SubagentTranscript = typeof SubagentTranscript.Type;

/**
 * What the page asks of one conversation: archive or restore it, delete it, rename it, or move
 * or pause its workflow. A retried change with the same `idempotencyKey` answers the first one's
 * operation.
 */
export const SessionChange = JsonTaggedUnion({
  Archive: { archived: Schema.Boolean, idempotencyKey: Schema.optional(Schema.String) },
  Delete: { idempotencyKey: Schema.String },
  /** Names the conversation; `null` puts the automatic title back. */
  Rename: { title: Schema.NullOr(Schema.NonEmptyString) },
  /** `stageOnly` with `goal` stops at a ready Plan for review; absent keeps the current value. */
  Move: { move: WorkflowMove, stageOnly: Schema.optionalKey(Schema.Boolean) },
  Control: { workflowAction: WorkflowAction },
});
export type SessionChange = typeof SessionChange.Type;

/** The MCP servers an editor attaches to a conversation, as ACP names them. */
export const EditorMcpServersRequest = Schema.Struct({ servers: Schema.Array(EditorMcpServer) });

/** The editor's servers a conversation kept, by name and transport only. */
export const EditorMcpServersKept = Schema.Struct({ servers: Schema.Array(EditorMcpServerView) });

/** How many approvals were discarded. */
export const InterruptsDiscarded = Schema.Struct({ discarded: Schema.Finite });

/** The project the request names is not registered. */
const UnknownProject = appRefusal(404, ["project_not_found"]);

/** The session the path names does not exist. */
const UnknownSession = appRefusal(404, ["session_not_found"]);

/** The folder asked for is not a checkout of the project's repository. */
const WorktreeRejected = appRefusal(422, ["worktree_rejected"]);

/** The external agent is not configured, trusted and running for the project. */
const AgentUnavailable = appRefusal(409, ["external_agent_unavailable"]);

/** No message of the conversation has the id the fork was asked to go through. */
const ForkPointMissing = appRefusal(404, ["fork_point_missing"]);

/** An external agent answers the conversation and keeps its history; it cannot be forked here. */
const ExternalAgentConversation = appRefusal(409, ["external_agent_conversation"]);

/**
 * A decision answer refused with its reason: the request is unknown or another card's (404), the
 * answer does not fit the question (400), or the request, card or facts moved on (409).
 */
const DecisionRefusals = [
  appRefusal(404, ["request_missing", "request_mismatch"]),
  appRefusal(400, ["answer_invalid"]),
  appRefusal(409, [
    "card_missing",
    "goal_superseded",
    "request_closed",
    "answer_conflict",
    "facts_changed",
  ]),
] as const;

/** A board change refused because the Plan or the card moved on; the code is the reason. */
const BoardEditRefused = appRefusal(409, [
  "plan_missing",
  "plan_closed",
  "plan_version_conflict",
  "card_missing",
  "card_finished",
  "card_status_changed",
  "card_transition_invalid",
  "card_not_waiting",
  "card_held",
  "card_not_held",
  "card_not_pending",
]);

/** The change would break the Plan's dependencies; `issues` says how. */
const PlanDependenciesRejected = refusalWith({ issues: Schema.NonEmptyArray(PlanDependencyIssue) })(
  422,
  ["plan_dependencies_rejected"],
);

/** The change names Goal outcomes that do not exist; `unknown` lists each card and id. */
const PlanOutcomesRejected = refusalWith({ unknown: Schema.NonEmptyArray(UnknownStepOutcome) })(
  422,
  ["plan_outcomes_rejected"],
);

/**
 * A kanban action the board's state does not fit, the reason as the code. `request_missing` is
 * also a decision's 404; only the orchestrator's tools raise it here, so it never reaches the page.
 */
const KanbanActionRefused = appRefusal(409, [
  "not_kanban",
  "card_missing",
  "card_running",
  "request_missing",
  "request_resolved",
  "reassign_needs_edit",
  "no_goal_change",
  "card_not_blocked",
  "card_not_running",
  "reorder_across_columns",
  "card_waiting",
  "card_has_dependents",
  "transfer_target_invalid",
  "not_worktree",
  "merge_started",
  "detached_head",
  "goal_has_work",
  "cards_started",
  "nothing_to_recheck",
  "needs_user",
  "split_too_deep",
]);

/** The Goal cannot start as a board: no Goal, no executing Plan, or no usable worktree. */
const KanbanStartRefused = appRefusal(409, [
  "goal_missing",
  "plan_not_executing",
  "worktree_unavailable",
  "spec_not_approved",
]);

/** The Goal's dependencies were refused; the code is the reason. */
const GoalScheduleRefused = appRefusal(409, [
  "goal_missing",
  "self_dependency",
  "other_project",
  "dependency_cycle",
]);

/** A branch name the scheduler refuses. */
const InvalidKanbanSettings = appRefusal(400, ["invalid_kanban_settings"]);

/** The dead-lettered card was requeued or finished meanwhile, or its worktree is in use. */
const KanbanStateChanged = appRefusal(409, ["queue_item_changed", "worktree_in_use"]);

/** An empty message, or one with an attachment the server does not have. */
const InvalidQueuedMessage = appRefusal(400, ["empty_message", "unknown_attachment"]);

/** Nothing is answering: the page starts a normal run with the message instead. */
const NotRunning = appRefusal(409, ["not_running"]);

/** The queued message is gone, delivered or being delivered, or not held when confirmed. */
const QueueChangeRefused = appRefusal(409, [
  "queue_not_found",
  "queue_delivered",
  "queue_not_held",
  "queue_reserved",
]);

/** The session is answering; the change waits until it ends. */
const RunInProgress = appRefusal(409, ["run_in_progress"]);

/** Nothing in the session is running to cancel. */
const NoRunningRun = appRefusal(409, ["no_running_run"]);

/**
 * The workflow cannot move or pause that way now; the code is the reason. A `run_in_progress`
 * reason is answered as `RunInProgress`.
 */
const WorkflowChangeRefused = appRefusal(409, [
  "goal_missing",
  "goal_not_active",
  "goal_not_paused",
  "goal_terminal",
  "plan_not_ready",
  "plan_outdated",
  "spec_empty",
  "spec_impure",
]);

/** The archive, restore or delete cannot start; `blocker` says why. */
export const LifecycleBlocked = LifecycleResult.cases.blocked.pipe(HttpApiSchema.status(409));

/** The session has no such subagent. */
const UnknownSubagent = appRefusal(404, ["subagent_not_found"]);

/** The session has no such subagent, or the run is not that subagent's. */
const UnknownSubagentRun = appRefusal(404, ["subagent_not_found", "run_not_found"]);

/** The offset is not one of the run's log. */
const InvalidStreamOffset = appRefusal(400, ["invalid_stream_offset"]);

/** The subagent ended, and a message wakes only a card's working agent, not a check or a merge. */
const SubagentFinished = appRefusal(409, ["agent_finished"]);

/** The approval is unknown, another session's, timed out, or answered the other way. */
const ApprovalNotPending = appRefusal(404, ["approval_not_pending"]);

/** Reading or writing the session's decisions, board or kanban failed; the cause stays on the server. */
const SessionStorageFailed = appRefusal(500, [
  "storage_failed",
  "kanban_storage_failed",
  "workflow_storage_failed",
  "schedule_storage_failed",
  "worktree_failed",
]);

/** The conversation has no Goal to read or change. */
const GoalMissing = appRefusal(409, ["goal_missing"]);

/**
 * The Goal's spec cannot be locked: it is empty, names code, its Overlay is not active, or the Goal
 * never wrote to the wiki.
 */
const WikiChangeRefused = appRefusal(409, [
  "spec_empty",
  "domain_impure",
  "overlay_not_active",
  "overlay_not_found",
]);

/** The Goal has no such question. */
const UnknownQuestion = appRefusal(404, ["question_not_found"]);

/** The answer names none of the question's choices. */
const ChoiceInvalid = appRefusal(422, ["choice_invalid"]);

/** A generated image is made and stored, but writing it into the conversation failed. */
const ImageRecordFailed = appRefusal(500, ["image_record_failed"]);

/** Every refusal of the group, for `appRefusalStatus`. */
export const sessionsRefusals = [
  UnknownProject,
  UnknownSession,
  AgentUnavailable,
  WorktreeRejected,
  ...DecisionRefusals,
  BoardEditRefused,
  PlanDependenciesRejected,
  PlanOutcomesRejected,
  KanbanActionRefused,
  KanbanStartRefused,
  GoalScheduleRefused,
  InvalidKanbanSettings,
  KanbanStateChanged,
  InvalidQueuedMessage,
  NotRunning,
  QueueChangeRefused,
  RunInProgress,
  NoRunningRun,
  WorkflowChangeRefused,
  UnknownSubagent,
  SubagentFinished,
  ApprovalNotPending,
  SessionStorageFailed,
  ImageRecordFailed,
  GoalMissing,
  WikiChangeRefused,
  UnknownQuestion,
  ChoiceInvalid,
];

const session = { session: Schema.String };

/** The skills an editor turned off for a conversation, by name. */
export const DisabledSkills = Schema.Struct({ names: Schema.Array(Schema.String) });
export type DisabledSkills = typeof DisabledSkills.Type;

/** A project's conversations and what each one runs (`/api/sessions/*`). */
export class SessionsGroup extends HttpApiGroup.make("sessions")
  .add(
    /**
     * Run state the transcript does not carry: whether a run is still producing and how the last
     * one ended.
     */
    HttpApiEndpoint.get("status", "/api/sessions/:session", {
      params: session,
      success: SessionRunState,
      error: [UnknownSession, SelectedProviderUnavailable],
    }),
    /**
     * Archives, restores or deletes the conversation, or moves or pauses its workflow. An archive
     * or restore answers the session; a delete its operation. Either one still waiting for a live
     * attempt to stop, or blocked on the way, is answered 202; one that cannot start, 409.
     */
    HttpApiEndpoint.post("change", "/api/sessions/:session", {
      params: session,
      payload: SessionChange,
      success: [
        Session,
        WorkflowState,
        LifecycleResult.cases.completed,
        LifecycleResult.cases.waiting_for_stop.pipe(HttpApiSchema.status(202)),
        LifecycleResult.cases.blocked.pipe(HttpApiSchema.status(202)),
      ],
      error: [UnknownSession, RunInProgress, WorkflowChangeRefused, LifecycleBlocked],
    }),
    /** The project's conversations, newest first; `archived=1` lists only the archived ones. */
    HttpApiEndpoint.get("list", "/api/sessions", {
      query: { project: Schema.NonEmptyString, archived: Schema.optional(Schema.Literal("1")) },
      success: Schema.Array(Session),
    }),
    /** Starts a conversation in a project. */
    HttpApiEndpoint.post("create", "/api/sessions", {
      payload: CreateSession,
      success: Session.pipe(HttpApiSchema.status(201)),
      error: [
        UnknownProject,
        AgentUnavailable,
        WorktreeRejected,
        ModelUnavailable,
        ProviderUnavailable,
        ModelListFailed,
      ],
    }),
    /** Copies the conversation through a message into a new one in the same project. */
    HttpApiEndpoint.post("fork", "/api/sessions/:session/fork", {
      params: session,
      payload: ForkSession,
      success: Session.pipe(HttpApiSchema.status(201)),
      error: [UnknownSession, ForkPointMissing, ExternalAgentConversation, WorktreeRejected],
    }),
    /** The board's cards waiting for a person's decision. */
    HttpApiEndpoint.get("decisions", "/api/sessions/:session/decisions", {
      params: session,
      success: Schema.Array(DeveloperDecisionRequest),
      error: [UnknownSession, SessionStorageFailed],
    }),
    /**
     * A person answers a card's decision, from its board or the project inbox. The same answer
     * again is accepted.
     */
    HttpApiEndpoint.post("answerDecision", "/api/sessions/:session/decisions/:decision", {
      params: { ...session, decision: Schema.String },
      payload: DecisionAnswerInput,
      success: DeveloperDecisionRequest,
      error: [...DecisionRefusals, SessionStorageFailed],
    }),
    /** The conversation's Goal wiki: effective view, Overlay diff against Base, conflicts. */
    HttpApiEndpoint.get("wiki", "/api/sessions/:session/wiki", {
      params: session,
      success: SessionWikiView,
      error: [UnknownSession, GoalMissing, SessionStorageFailed],
    }),
    /** Locks the Goal's spec (draft to approved) or opens it again (approved to draft). */
    HttpApiEndpoint.post("changeWiki", "/api/sessions/:session/wiki", {
      params: session,
      payload: WikiCommand,
      success: WikiCommandResult,
      error: [UnknownSession, GoalMissing, WikiChangeRefused, SessionStorageFailed],
    }),
    /** The Goal's domain questions, their answers and reconciliation, and copy text. */
    HttpApiEndpoint.get("questions", "/api/sessions/:session/questions", {
      params: session,
      success: SessionQuestionsView,
      error: [UnknownSession, GoalMissing, SessionStorageFailed],
    }),
    /** The answer to a domain question arrives; it is taken in as 4-A says. */
    HttpApiEndpoint.post("answerQuestion", "/api/sessions/:session/questions/:question", {
      params: { ...session, question: Schema.String },
      payload: QuestionAnswerRequest,
      success: QuestionAnswer,
      error: [UnknownSession, GoalMissing, UnknownQuestion, ChoiceInvalid, SessionStorageFailed],
    }),
    /** The Goal's 배포 전 브리핑 (Checkpoint ②). Never a code diff. */
    HttpApiEndpoint.get("briefing", "/api/sessions/:session/briefing", {
      params: session,
      success: PreReleaseBriefingView,
      error: [UnknownSession, GoalMissing, SessionStorageFailed],
    }),
    /** The Plan as cards, who changed them, and the changes waiting for the orchestrator. */
    HttpApiEndpoint.get("board", "/api/sessions/:session/board", {
      params: session,
      success: BoardView,
      error: [UnknownSession, SessionStorageFailed],
    }),
    /**
     * The user adds, edits, moves or cancels a card, or closes the Plan. A change to an executing
     * card is stored as a request (202) instead.
     */
    HttpApiEndpoint.post("editBoard", "/api/sessions/:session/board", {
      params: session,
      payload: BoardEdit,
      success: [BoardEditApplied, BoardEditRequested.pipe(HttpApiSchema.status(202))],
      error: [
        UnknownSession,
        BoardEditRefused,
        PlanDependenciesRejected,
        PlanOutcomesRejected,
        SessionStorageFailed,
      ],
    }),
    /** Whether the Goal runs as a kanban board, and why its cards stopped. */
    HttpApiEndpoint.get("kanban", "/api/sessions/:session/kanban", {
      params: session,
      success: KanbanView,
      error: [UnknownSession, SessionStorageFailed],
    }),
    /** Where a card's work is on disk; null when the card has no folder now. */
    HttpApiEndpoint.get("cardFolder", "/api/sessions/:session/kanban/cards/:card/folder", {
      params: { ...session, card: Schema.String },
      success: Schema.NullOr(CardFolderView),
      error: [UnknownSession, SessionStorageFailed],
    }),
    /**
     * Starts the board, restarts its loop, sets the Goals it waits for or its target branch, or
     * carries out what a person meant by dragging a card. The owner decides the card's status and
     * refuses an intent the card's state does not fit; a change request to an executing card is
     * stored (202).
     */
    HttpApiEndpoint.post("kanbanAction", "/api/sessions/:session/kanban", {
      params: session,
      payload: Schema.Union([KanbanCommand, BoardIntent]),
      success: [
        KanbanStarted,
        KanbanLoopRestarted,
        KanbanOutcomesRechecked,
        GoalDependencies,
        GoalRetargeted,
        BoardEditApplied,
        BoardEditRequested.pipe(HttpApiSchema.status(202)),
      ],
      error: [
        UnknownProject,
        UnknownSession,
        BoardEditRefused,
        PlanDependenciesRejected,
        PlanOutcomesRejected,
        KanbanActionRefused,
        KanbanStartRefused,
        GoalScheduleRefused,
        InvalidKanbanSettings,
        KanbanStateChanged,
        SessionStorageFailed,
      ],
    }),
    /** Messages waiting to reach the agent, and those the latest run delivered. */
    HttpApiEndpoint.get("queue", "/api/sessions/:session/queue", {
      params: session,
      success: QueueSnapshot,
      error: UnknownSession,
    }),
    /** The orchestrator's notifications that wait for the conversation's next answer. */
    HttpApiEndpoint.get("notifications", "/api/sessions/:session/notifications", {
      params: session,
      success: WaitingNotifications,
      error: UnknownSession,
    }),
    /**
     * A message written while a run answers: it goes at the next tool-call boundary, or in the
     * next run the server starts; `interrupt` also cuts the answer being written. `not_running`
     * means the page starts a normal run instead.
     */
    HttpApiEndpoint.post("enqueue", "/api/sessions/:session/queue", {
      params: session,
      payload: QueueRequest,
      success: QueuedMessage.pipe(HttpApiSchema.status(201)),
      error: [UnknownSession, InvalidQueuedMessage, NotRunning],
    }),
    /** Edits, saves, removes or confirms one queued message; a removed one answers null. */
    HttpApiEndpoint.post("editQueued", "/api/sessions/:session/queue/:message", {
      params: { ...session, message: Schema.String },
      payload: QueueEditRequest,
      success: Schema.NullOr(QueuedMessage),
      error: QueueChangeRefused,
    }),
    /**
     * Where the session's subagents stand, oldest first, without their tasks and answers: a screen
     * reads this on every change and an agent's conversation on its own. `id`, repeated, keeps only
     * those agents; one the session does not have is left out. A board agent carries its card's
     * title while the card is the conversation's current Goal's.
     */
    HttpApiEndpoint.get("subagentStatus", "/api/sessions/:session/subagents/status", {
      params: session,
      query: { id: Schema.optional(Schema.Array(Schema.String)) },
      success: Schema.Array(SubagentStatusView),
      error: UnknownSession,
    }),
    /**
     * A person's message to one subagent. A running one reads it when one of its tool calls
     * returns (201, `Queued`); one that ends first fails it. A card's working agent that ended is
     * woken: its card reopens and goes on in that agent's conversation from the message (202,
     * `CardReopened`), or, when the card is done or off a running board, the message goes to the
     * conversation's planner (202, `SentToPlanner`). Any other agent that ended refuses it with
     * 409 `agent_finished`.
     */
    HttpApiEndpoint.post("messageSubagent", "/api/sessions/:session/subagents/:subagent/messages", {
      params: { ...session, subagent: Schema.String },
      payload: Schema.Struct({ text: Schema.String }),
      success: [
        SubagentMessageSent.cases.Queued.pipe(HttpApiSchema.status(201)),
        SubagentMessageSent.cases.CardReopened.pipe(HttpApiSchema.status(202)),
        SubagentMessageSent.cases.SentToPlanner.pipe(HttpApiSchema.status(202)),
      ],
      error: [UnknownSubagent, SubagentFinished, InvalidQueuedMessage],
    }),
    /** The newest `limit` messages of one subagent's saved conversation, or those before `before`. */
    HttpApiEndpoint.get("subagentTranscript", "/api/sessions/:session/subagents/:subagent", {
      params: { ...session, subagent: Schema.String },
      query: { limit: PageSize, before: Schema.optional(Schema.String) },
      success: SubagentTranscript,
      error: UnknownSubagent,
    }),
    /**
     * One subagent's run, the one its transcript page names as active, after `after` or from its
     * start, as the chat's `join` follows a run of its own. The run's log is kept in memory: a run
     * of an earlier start ends the stream with `run_events_unavailable`.
     */
    HttpApiEndpoint.get(
      "subagentRunEvents",
      "/api/sessions/:session/subagents/:subagent/runs/:run/events",
      {
        params: { ...session, subagent: Schema.String, run: Schema.String },
        query: { after: Schema.optional(Schema.String) },
        success: RunEvents,
        error: [UnknownSubagentRun, InvalidStreamOffset],
      },
    ),
    /**
     * Calls waiting for the user that could not pause the run: a subagent's, or an external
     * agent's own permission requests.
     */
    HttpApiEndpoint.get("approvals", "/api/sessions/:session/approvals", {
      params: session,
      success: Schema.Array(RelayedApprovalView),
      error: UnknownSession,
    }),
    /** Answers a waiting call; the calls still waiting come back. */
    HttpApiEndpoint.post("answerApproval", "/api/sessions/:session/approvals/:approval", {
      params: { ...session, approval: Schema.String },
      payload: Schema.Struct({ approved: Schema.Boolean }),
      success: Schema.Array(RelayedApprovalView),
      error: ApprovalNotPending,
    }),
    /**
     * Stops the session's running run and its subagents. Closing or reloading the page never does;
     * this is the only way to end a run early. `stopped` is false when it had not ended in time.
     */
    HttpApiEndpoint.post("cancel", "/api/sessions/:session/cancel", {
      params: session,
      success: CancelResult,
      error: NoRunningRun,
    }),
    /**
     * `/compact`: the model is no longer sent the tool output it has already answered from; each
     * cleared output keeps a pointer to its memory node.
     */
    HttpApiEndpoint.post("compact", "/api/sessions/:session/compact", {
      params: session,
      success: CompactResult,
      error: [UnknownSession, RunInProgress, SelectedProviderUnavailable],
    }),
    /**
     * Gives the conversation a model of its own, or with null lets it follow the app's selected
     * model again. The next run uses it; a run in progress keeps the model it started with.
     */
    HttpApiEndpoint.post("setModel", "/api/sessions/:session/model", {
      params: session,
      payload: Schema.Struct({ model: Schema.NullOr(ModelSelection) }),
      success: Session,
      error: [UnknownSession, ModelUnavailable, ProviderUnavailable, ModelListFailed],
    }),
    /**
     * Gives the conversation a permission mode of its own, or with null lets it follow its
     * project's again. Calls asked from then on are judged under it, also in a run in progress
     * that has not built its tools yet; a Goal's cards read it on the board's next look.
     */
    HttpApiEndpoint.post("setPermissionMode", "/api/sessions/:session/permission-mode", {
      params: session,
      payload: Schema.Struct({ mode: Schema.NullOr(PermissionMode) }),
      success: Session,
      error: UnknownSession,
    }),
    /**
     * Replaces the MCP servers an editor attached to the conversation; an empty list clears them.
     * Its runs, subagents and Goal cards get their tools from the next run on, without the
     * project's trust step. They are kept in memory only, and the answer names each kept server
     * and its transport, never its command, URL, environment or headers.
     */
    HttpApiEndpoint.post("setMcpServers", "/api/sessions/:session/mcp-servers", {
      params: session,
      payload: EditorMcpServersRequest,
      success: EditorMcpServersKept,
      error: UnknownSession,
    }),
    /**
     * The skills a run of the conversation can use now, without the ones its editor turned off:
     * what an editor expands a skill named in a message against.
     */
    HttpApiEndpoint.get("skills", "/api/sessions/:session/skills", {
      params: session,
      success: SkillCatalog,
      error: UnknownSession,
    }),
    /**
     * Replaces the skills the conversation's editor turned off; an empty list turns none off. Its
     * runs, subagents and Goal cards leave them out from their next skill lookup. A name matches a
     * skill whatever its case. Answers the names as kept.
     */
    HttpApiEndpoint.post("setDisabledSkills", "/api/sessions/:session/disabled-skills", {
      params: session,
      payload: DisabledSkills,
      success: DisabledSkills,
      error: UnknownSession,
    }),
    /**
     * A paid image made from the user's prompt as written and kept in the conversation as the
     * prompt, a `generate_image` call and its result. The page asks the user before it calls.
     */
    HttpApiEndpoint.post("generateImage", "/api/sessions/:session/images", {
      params: session,
      payload: GenerateImage,
      success: GeneratedImage,
      error: [
        UnknownSession,
        RunInProgress,
        SelectedProviderUnavailable,
        ApprovalRequired,
        RouteUnavailable,
        ExecutionFailed,
        ImageRecordFailed,
      ],
    }),
    /** Abandons approvals whose continuation was lost; the approval-required tools never run. */
    HttpApiEndpoint.post("discardInterrupts", "/api/sessions/:session/interrupts/discard", {
      params: session,
      success: InterruptsDiscarded,
      error: [UnknownSession, RunInProgress],
    }),
  )
  .middleware(SameSite) {}
