import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { CancelResult, CompactResult, SessionRunState } from "../../agent/run-state.ts";
import { SubagentApprovalRequestView } from "../../approvals/subagent-request-state.ts";
import {
  GoalTaskFolderView,
  DecisionAnswer,
  DeveloperDecisionRequest,
  GoalMergeSettingsRefusalReason,
  BoardIntentRefusalReason,
  RunningBoardView,
  BoardStarted,
  BoardStartRefusalReason,
} from "../../goal-board/contracts.ts";
import { EditorMcpServer, EditorMcpServerView } from "../../mcp/contracts.ts";
import { PermissionMode } from "../../projects/contracts.ts";
import { ModelSelection } from "../../providers/contracts.ts";
import {
  QueuedMessage,
  QueuedMessageEditRequest,
  QueuedMessageRequest,
  QueuedMessagesSnapshot,
} from "../../queued-messages/queue-state.ts";
import { Session } from "../../sessions/contracts.ts";
import { SkillCatalog } from "../../skills/contracts.ts";
import {
  SubagentMessageSent,
  SubagentStatusView,
  SubagentView,
} from "../../subagents/subagent-state.ts";
import {
  GoalApproval,
  BoardEdit,
  BoardEditApplied,
  BoardEditRefusalReason,
  BoardEditRequested,
  BoardIntent,
  BoardView,
  GoalAction,
  GoalActionReason,
  GoalPhaseMove,
  GoalState,
} from "../../goals/contracts.ts";
import { LifecycleResult } from "../../agent-delegations/contracts.ts";
import { PlanDependencyIssue } from "../../goals/goal-task-dependencies.ts";
import { UnknownGoalTaskExpectedResult } from "../../goals/goal-task-expected-results.ts";
import { ChatMessage, ChatSnapshot, PageSize, RunEvents } from "../chat-api.ts";
import { engineRefusalFields, refusalWith, SameSite } from "../refusal.ts";
import {
  ApprovalRequired,
  ExecutionFailed,
  GeneratedImage,
  GenerateImage,
  RouteUnavailable,
} from "./image-generation.ts";
import {
  ModelListFailed,
  ModelUnavailable,
  ProviderUnavailable,
  SelectedProviderUnavailable,
} from "./providers.ts";
import { jsonTagged, JsonTaggedUnion } from "../../json-tagged-union.ts";
import { GoalMergeBriefingView, WikiDiff } from "../../goal-board/goal-merge-briefing.ts";
import { QuestionAnswer, DomainQuestion } from "../../questions/contracts.ts";
import { SpecVersion, OverlayStatus, WikiConflict, WikiView } from "../../wiki/contracts.ts";

const engineRefusal = refusalWith(engineRefusalFields);

/** A conversation to start in a project. */
const CreateSession = Schema.Struct({
  projectId: Schema.NonEmptyString,
  title: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * The model it starts on, checked before anything is created; left out, it starts on the engine's
   * selected model.
   */
  model: Schema.optional(ModelSelection),
  /** Its own permission mode; left out, it follows its project's. */
  permissionMode: Schema.optional(PermissionMode),
  /**
   * The folder its runs and its Goal work in, as an absolute path: a git worktree of the project's
   * repository, such as an editor thread's own worktree. Left out, or the project's own folder, it
   * works in the project's folder. Any other folder is refused with `worktree_rejected`.
   */
  worktreePath: Schema.optional(Schema.NonEmptyString),
});
type CreateSession = typeof CreateSession.Type;

/**
 * A new conversation with this one's messages through a chosen message: the run that message
 * belongs to, to its end. Its Goal, Goal tasks and queue stay with this conversation.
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

/** A person's answer to a Goal task's decision, for the facts they saw. */
export const DecisionAnswerInput = Schema.Struct({
  goalInstanceId: Schema.String,
  goalTaskId: Schema.String,
  /** The facts the person saw; the request's latest are answered only. */
  factsSeq: Schema.Int,
  answer: DecisionAnswer,
});
export type DecisionAnswerInput = typeof DecisionAnswerInput.Type;

/** The conversation's Goal wiki: its effective view, what its Overlay changes and its conflicts. */
export const SessionWikiView = Schema.Struct({
  changedRules: Schema.optionalKey(Schema.Array(Schema.String)),
  specVersion: Schema.optionalKey(Schema.String),
  goalInstanceId: Schema.String,
  overlayStatus: Schema.NullOr(OverlayStatus),
  view: WikiView,
  diff: WikiDiff,
  conflicts: Schema.Array(WikiConflict),
});
export type SessionWikiView = typeof SessionWikiView.Type;

/** A person locks the Goal's spec or opens it again. */
export const WikiCommand = JsonTaggedUnion({
  ApproveOverlay: { approval: Schema.optionalKey(SpecVersion) },
  ReopenOverlay: { approval: Schema.optionalKey(SpecVersion) },
});
export type WikiCommand = typeof WikiCommand.Type;

/** The Overlay's status after a wiki command; null when the Goal has no Overlay. */
export const WikiCommandResult = Schema.Struct({ overlayStatus: Schema.NullOr(OverlayStatus) });
export type WikiCommandResult = typeof WikiCommandResult.Type;

/** One recipient role's questions as copy-paste text. */
const DomainQuestionBundleView = Schema.Struct({
  recipientRole: Schema.String,
  questionIds: Schema.Array(Schema.String),
  copyText: Schema.String,
});

/** The Goal's domain questions with their answers, bundles and all their copy text. */
export const SessionQuestionsView = Schema.Struct({
  specVersion: Schema.optionalKey(Schema.String),
  goalInstanceId: Schema.String,
  questions: Schema.Array(DomainQuestion),
  reconcilingCount: Schema.Int,
  bundles: Schema.Array(DomainQuestionBundleView),
  allCopyText: Schema.String,
});
export type SessionQuestionsView = typeof SessionQuestionsView.Type;

/** The answer to one domain question, as a person enters it. */
export const QuestionAnswerRequest = Schema.Struct({
  choiceId: Schema.String,
  note: Schema.optional(Schema.String),
});
export type QuestionAnswerRequest = typeof QuestionAnswerRequest.Type;

/** The board's own commands; a `BoardIntent` is what a person meant by dragging a Goal task. */
export const RunningBoardCommand = Schema.Union([
  /** Runs the executing Plan as a Goal board. */
  Schema.TaggedStruct("Start", { approval: Schema.optionalKey(GoalApproval) }).pipe(jsonTagged),
  /** Runs Goal orchestration again after it stopped on exhausted retries or a defect. */
  Schema.TaggedStruct("RestartOrchestration", {}).pipe(jsonTagged),
  /** The Goals this Goal waits for; an empty list lifts the wait. */
  Schema.TaggedStruct("SetDependencies", { dependsOn: Schema.Array(Schema.String) }).pipe(
    jsonTagged,
  ),
  /** Targets the branch checked out in the project now, before the Goal has work of its own. */
  Schema.TaggedStruct("Retarget", {}).pipe(jsonTagged),
  /** Runs again the Goal task, expected result and Goal Verifications that ended without a result. */
  Schema.TaggedStruct("RetryVerification", {}).pipe(jsonTagged),
]).pipe(Schema.toTaggedUnion("_tag"));
export type RunningBoardCommand = typeof RunningBoardCommand.Type;

/** Whether the session's Goal runs as a Goal board, and what its orchestration knows about the Goal tasks. */
const RunningBoardState = Schema.Union([
  Schema.Struct({ active: Schema.Literal(false) }),
  Schema.Struct({ active: Schema.Literal(true), ...RunningBoardView.fields }),
]);
type RunningBoardState = typeof RunningBoardState.Type;

/** Goal orchestration runs again. */
export const GoalOrchestrationRestarted = Schema.Struct({ restarted: Schema.Literal(true) });

/** The board will retry verification for items still unverified. */
export const VerificationRetryRequested = Schema.Struct({ rerun: Schema.Literal(true) });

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
 * or pause its Goal. A retried change with the same `idempotencyKey` answers the first one's
 * operation.
 */
export const SessionChange = JsonTaggedUnion({
  Archive: { archived: Schema.Boolean, idempotencyKey: Schema.optional(Schema.String) },
  Delete: { idempotencyKey: Schema.String },
  /** Names the conversation; `null` puts the automatic title back. */
  Rename: { title: Schema.NullOr(Schema.NonEmptyString) },
  /** `stageOnly` with `goal` stops at a ready Plan for review; absent keeps the current value. */
  Move: {
    move: GoalPhaseMove,
    approval: Schema.optionalKey(GoalApproval),
    stageOnly: Schema.optionalKey(Schema.Boolean),
  },
  Control: { goalAction: GoalAction },
});
export type SessionChange = typeof SessionChange.Type;

/** The MCP servers an editor attaches to a conversation, as ACP names them. */
export const EditorMcpServersRequest = Schema.Struct({ servers: Schema.Array(EditorMcpServer) });

/** The editor's servers a conversation kept, by name and transport only. */
export const EditorMcpServersKept = Schema.Struct({ servers: Schema.Array(EditorMcpServerView) });

/** The project the request names is not registered. */
const UnknownProject = engineRefusal(404, ["project_not_found"]);

/** The session the path names does not exist. */
const UnknownSession = engineRefusal(404, ["session_not_found"]);

/** The folder asked for is not a worktree of the project's repository. */
const WorktreeRejected = engineRefusal(422, ["worktree_rejected"]);

/** No message of the conversation has the id the fork was asked to go through. */
const ForkPointMissing = engineRefusal(404, ["fork_point_missing"]);

/**
 * A decision answer refused with its reason: the request is unknown or another Goal task's (404), the
 * answer does not fit the question (400), or the request, Goal task or facts moved on (409).
 */
const DecisionRefusals = [
  engineRefusal(404, ["request_missing", "request_mismatch"]),
  engineRefusal(400, ["answer_invalid"]),
  engineRefusal(409, [
    "goal_task_missing",
    "goal_superseded",
    "request_closed",
    "answer_conflict",
    "facts_changed",
  ]),
] as const;

const BoardEditRefused = engineRefusal(409, BoardEditRefusalReason.literals);

/** The change would break the Plan's dependencies; `issues` says how. */
const PlanDependenciesRejected = refusalWith({ issues: Schema.NonEmptyArray(PlanDependencyIssue) })(
  422,
  ["plan_dependencies_rejected"],
);

/** The change names Goal expected results that do not exist; `unknown` lists each Goal task and id. */
const PlanExpectedResultsRejected = refusalWith({
  unknown: Schema.NonEmptyArray(UnknownGoalTaskExpectedResult),
})(422, ["plan_expected_results_rejected"]);

const BoardIntentRefused = engineRefusal(409, BoardIntentRefusalReason.literals);
const BoardStartRefused = engineRefusal(409, BoardStartRefusalReason.literals);
const GoalMergeSettingsRefused = engineRefusal(409, GoalMergeSettingsRefusalReason.literals);

/** A branch name the scheduler refuses. */
const InvalidBoardSettings = engineRefusal(400, ["invalid_board_settings"]);

/** The dead-lettered Goal task was requeued or finished meanwhile, or its worktree is in use. */
const BoardStateChanged = engineRefusal(409, ["queue_item_changed", "worktree_in_use"]);

/** An empty message, or one with an attachment the server does not have. */
const InvalidQueuedMessage = engineRefusal(400, ["empty_message", "unknown_attachment"]);

/** Nothing is answering: the page starts a normal run with the message instead. */
const NotRunning = engineRefusal(409, ["not_running"]);

/** The queued message is gone, delivered or being delivered, or not suspended when confirmed. */
const QueuedMessageChangeRefused = engineRefusal(409, [
  "queued_message_not_found",
  "queued_message_delivered",
  "queued_message_not_suspended",
  "queued_message_reserved",
]);

/** The session is answering; the change waits until it ends. */
const RunInProgress = engineRefusal(409, ["run_in_progress"]);

/** Nothing in the session is running to cancel. */
const NoRunningRun = engineRefusal(409, ["no_running_run"]);

/** The Goal cannot move or pause that way now; the code is the reason. */
const GoalStateChangeRefused = engineRefusal(409, GoalActionReason.literals);

/** The archive, restore or delete cannot start; `blocker` says why. */
const LifecycleBlocked = LifecycleResult.cases.blocked.pipe(HttpApiSchema.status(409));

/** The session has no such subagent. */
const UnknownSubagent = engineRefusal(404, ["subagent_not_found"]);

/** The session has no such subagent, or the run is not that subagent's. */
const UnknownSubagentRun = engineRefusal(404, ["subagent_not_found", "run_not_found"]);

/** The offset is not one of the run's log. */
const InvalidStreamOffset = engineRefusal(400, ["invalid_stream_offset"]);

/** The subagent ended, and a message wakes only a Goal task's working agent, not a check or a merge. */
const SubagentFinished = engineRefusal(409, ["agent_finished"]);

/** The approval is unknown, another session's, timed out, or answered the other way. */
const ApprovalNotPending = engineRefusal(404, ["approval_not_pending"]);

/** Reading or writing the session's decisions, board or its run failed; the cause stays on the server. */
const SessionStorageFailed = engineRefusal(500, [
  "storage_failed",
  "board_storage_failed",
  "goal_state_storage_failed",
  "goal_merge_settings_storage_failed",
  "worktree_failed",
]);

/** The conversation has no Goal to read or change. */
const GoalMissing = engineRefusal(409, ["goal_missing"]);

/**
 * The Goal's spec cannot be locked: it is empty, names code, its Overlay is not active, or the Goal
 * never wrote to the wiki.
 */
const WikiChangeRefused = engineRefusal(409, [
  "spec_changed",
  "spec_empty",
  "domain_impure",
  "overlay_not_active",
  "overlay_not_found",
]);

/** The Goal has no such question. */
const UnknownQuestion = engineRefusal(404, ["question_not_found"]);

/** The answer names none of the question's choices. */
const ChoiceInvalid = engineRefusal(422, ["choice_invalid"]);

/** A generated image is made and stored, but writing it into the conversation failed. */
const ImageRecordFailed = engineRefusal(500, ["image_record_failed"]);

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
     * Archives, restores or deletes the conversation, or moves or pause its Goal. An archive
     * or restore answers the session; a delete its operation. Either one still waiting for a live
     * attempt to stop, or blocked on the way, is answered 202; one that cannot start, 409.
     */
    HttpApiEndpoint.post("change", "/api/sessions/:session", {
      params: session,
      payload: SessionChange,
      success: [
        Session,
        GoalState,
        LifecycleResult.cases.completed,
        LifecycleResult.cases.waiting_for_stop.pipe(HttpApiSchema.status(202)),
        LifecycleResult.cases.blocked.pipe(HttpApiSchema.status(202)),
      ],
      error: [UnknownSession, GoalStateChangeRefused, LifecycleBlocked],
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
      error: [UnknownSession, ForkPointMissing, WorktreeRejected],
    }),
    /** The board's Goal tasks waiting for a person's decision. */
    HttpApiEndpoint.get("decisions", "/api/sessions/:session/decisions", {
      params: session,
      success: Schema.Array(DeveloperDecisionRequest),
      error: [UnknownSession, SessionStorageFailed],
    }),
    /**
     * A person answers a Goal task's decision. The same answer again is accepted.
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
    /** The Goal's domain questions, answers, Goal Task Reconciliation status and copy text. */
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
    /** The Goal 병합 브리핑. Never a code diff. */
    HttpApiEndpoint.get("briefing", "/api/sessions/:session/briefing", {
      params: session,
      success: GoalMergeBriefingView,
      error: [UnknownSession, GoalMissing, SessionStorageFailed],
    }),
    /** The Plan as Goal tasks, who changed them, and the changes waiting for the planner. */
    HttpApiEndpoint.get("board", "/api/sessions/:session/board", {
      params: session,
      success: BoardView,
      error: [UnknownSession, SessionStorageFailed],
    }),
    /**
     * The user adds, edits, moves or cancels a Goal task, or closes the Plan. A change to an executing
     * Goal task is stored as a request (202) instead.
     */
    HttpApiEndpoint.post("editBoard", "/api/sessions/:session/board", {
      params: session,
      payload: BoardEdit,
      success: [BoardEditApplied, BoardEditRequested.pipe(HttpApiSchema.status(202))],
      error: [
        UnknownSession,
        BoardEditRefused,
        PlanDependenciesRejected,
        PlanExpectedResultsRejected,
        SessionStorageFailed,
      ],
    }),
    /** Whether the Goal runs as a Goal board, and why its Goal tasks stopped. */
    HttpApiEndpoint.get("runningBoard", "/api/sessions/:session/running-board", {
      params: session,
      success: RunningBoardState,
      error: [UnknownSession, SessionStorageFailed],
    }),
    /** Where a Goal task's work is on disk; null when the Goal task has no folder now. */
    HttpApiEndpoint.get(
      "goalTaskFolder",
      "/api/sessions/:session/board/goal-tasks/:goalTask/folder",
      {
        params: { ...session, goalTask: Schema.String },
        success: Schema.NullOr(GoalTaskFolderView),
        error: [UnknownSession, SessionStorageFailed],
      },
    ),
    /**
     * Starts the board, restarts its orchestration, sets the Goals it waits for or its target branch, or
     * carries out what a person meant by dragging a Goal task. The owner decides the Goal task's status and
     * refuses an intent the Goal task's state does not fit; a change request to an executing Goal task is
     * stored (202).
     */
    HttpApiEndpoint.post("runningBoardAction", "/api/sessions/:session/running-board", {
      params: session,
      payload: Schema.Union([RunningBoardCommand, BoardIntent]),
      success: [
        BoardStarted,
        GoalOrchestrationRestarted,
        VerificationRetryRequested,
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
        PlanExpectedResultsRejected,
        BoardIntentRefused,
        BoardStartRefused,
        GoalMergeSettingsRefused,
        InvalidBoardSettings,
        BoardStateChanged,
        SessionStorageFailed,
      ],
    }),
    /** Messages waiting to reach the agent, and those the latest run delivered. */
    HttpApiEndpoint.get("queuedMessages", "/api/sessions/:session/queued-messages", {
      params: session,
      success: QueuedMessagesSnapshot,
      error: UnknownSession,
    }),
    /**
     * A message written while a run answers: it goes at the next tool-call boundary, or in the
     * next run the server starts; `steer` also cuts the answer being written. `not_running`
     * means the page starts a normal run instead.
     */
    HttpApiEndpoint.post("addQueuedMessage", "/api/sessions/:session/queued-messages", {
      params: session,
      payload: QueuedMessageRequest,
      success: QueuedMessage.pipe(HttpApiSchema.status(201)),
      error: [UnknownSession, InvalidQueuedMessage, NotRunning],
    }),
    /** Edits, saves, removes or confirms one queued message; a removed one answers null. */
    HttpApiEndpoint.post("editQueuedMessage", "/api/sessions/:session/queued-messages/:message", {
      params: { ...session, message: Schema.String },
      payload: QueuedMessageEditRequest,
      success: Schema.NullOr(QueuedMessage),
      error: QueuedMessageChangeRefused,
    }),
    /**
     * Where the session's subagents stand, oldest first, without their tasks and answers: a screen
     * reads this on every change and an agent's conversation on its own. `id`, repeated, keeps only
     * those agents; one the session does not have is left out. A board agent carries its Goal task's
     * title while the Goal task is the conversation's current Goal's.
     */
    HttpApiEndpoint.get("subagentStatus", "/api/sessions/:session/subagents/status", {
      params: session,
      query: { id: Schema.optional(Schema.Array(Schema.String)) },
      success: Schema.Array(SubagentStatusView),
      error: UnknownSession,
    }),
    /**
     * A person's message to one subagent. A running one reads it when one of its tool calls
     * returns (201, `Queued`); one that ends first fails it. A Goal task's working agent that ended is
     * woken: its Goal task reopens and goes on in that agent's conversation from the message (202,
     * `GoalTaskReopened`), or, when the Goal task is done or off a running board, the message goes to the
     * conversation's planner (202, `SentToPlanner`). Any other agent that ended refuses it with
     * 409 `agent_finished`.
     */
    HttpApiEndpoint.post("messageSubagent", "/api/sessions/:session/subagents/:subagent/messages", {
      params: { ...session, subagent: Schema.String },
      payload: Schema.Struct({ text: Schema.String }),
      success: [
        SubagentMessageSent.cases.Queued.pipe(HttpApiSchema.status(201)),
        SubagentMessageSent.cases.GoalTaskReopened.pipe(HttpApiSchema.status(202)),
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
    /** Subagent calls waiting for the user's approval. */
    HttpApiEndpoint.get("approvals", "/api/sessions/:session/approvals", {
      params: session,
      success: Schema.Array(SubagentApprovalRequestView),
      error: UnknownSession,
    }),
    /** Answers a waiting call; the calls still waiting come back. */
    HttpApiEndpoint.post("answerApproval", "/api/sessions/:session/approvals/:approval", {
      params: { ...session, approval: Schema.String },
      payload: Schema.Struct({ approved: Schema.Boolean }),
      success: Schema.Array(SubagentApprovalRequestView),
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
     * Gives the conversation a model of its own, or with null lets it follow the engine's selected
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
     * that has not built its tools yet; a Goal's Goal tasks read it on the board's next look.
     */
    HttpApiEndpoint.post("setPermissionMode", "/api/sessions/:session/permission-mode", {
      params: session,
      payload: Schema.Struct({ mode: Schema.NullOr(PermissionMode) }),
      success: Session,
      error: UnknownSession,
    }),
    /**
     * Replaces the MCP servers an editor attached to the conversation; an empty list clears them.
     * Its runs, subagents and Goal tasks get their tools from the next run on, without the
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
     * runs, subagents and Goal tasks leave them out from their next skill lookup. A name matches a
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
  )
  .middleware(SameSite) {}
