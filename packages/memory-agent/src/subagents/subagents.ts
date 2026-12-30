import { Array as Arr, Data, Exit, Fiber, HashMap, HashSet, Iterable, Predicate } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import { Function as EffectFunction } from "effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { isTruthy } from "../truthy.ts";
import { aborted } from "../runtime/aborted.ts";
import { abortedByShutdown, serviceShutdown } from "../runtime/run-cancellation.ts";
import { boardAgentOf, isBoardRun } from "../goal-board/board-run.ts";
import { projectInstructionsHook } from "../agent/project-instructions.ts";
import { serverRestartedCode } from "../agent/run-state.ts";
import {
  Cause,
  Stream,
  Clock,
  DateTime,
  Context,
  Deferred,
  Duration,
  Effect,
  FiberMap,
  FileSystem,
  Layer,
  Match,
  Option,
  Path,
  PubSub,
  Ref,
  Schedule,
  Schema,
  Struct,
  SynchronizedRef,
} from "effect";
import { keyedSerialLimit } from "../concurrency/keyed-limit.ts";
import { ApiUsage, apiUsageHook } from "../agent/api-usage.ts";
import { Attachments } from "../attachments/attachments.ts";
import { modelImagesHook } from "../attachments/model-images.ts";
import { ContextStrategies } from "../agent/context-strategy.ts";
import { DisconnectedCallChecks } from "../agent/disconnected-call-check.ts";
import { disconnectedCallsMessage } from "../agent/model-notice.ts";
import type { AgUiEvent } from "../runs/chunks.ts";
import {
  asRunFailed,
  modelFailureOf,
  type PlannedCall,
  type RunHook,
  runChat,
} from "../runs/run.ts";
import { memoryRunLogs, runAcceptedEvent, type RunLogFailed } from "../runs/run-log.ts";
import { CallResult } from "../runs/tool-call-order.ts";
import { madeProgress, retriedAfter, RunStore } from "../runs/store.ts";
import { optionalProperty } from "../optional-property.ts";
import { ActiveProvider } from "../providers/active-provider.ts";
import type { ModelSelection } from "../providers/contracts.ts";
import { AutoReview } from "../approvals/auto-review.ts";
import { SubagentApprovalRequests } from "../approvals/subagent-requests.ts";
import { ApprovalRequester } from "../approvals/subagent-request-state.ts";
import { blockedByReview, userDenied } from "../approvals/refusals.ts";
import { answeredReason, askEveryCallReason, ApprovalDecisions } from "../approvals/reviews.ts";
import { i18n } from "../i18n.ts";
import { ProjectCommands } from "../projects/commands.ts";
import { ProjectVocabulary } from "../projects/project-vocabulary.ts";
import type { Project } from "../projects/projects.ts";
import { QueuedMessageDelivery } from "../queued-messages/delivery.ts";
import { QueuedMessages } from "../queued-messages/queue.ts";
import type { QueuedMessage } from "../queued-messages/queue-state.ts";
import { CodeTools, type ProgramCallRefusal } from "../tools/code.ts";
import { programAskingTools } from "../tools/definitions.ts";
import { SkillReviews } from "../skills/skill-review.ts";
import { repeatGuardHook, repeatedToolCallCode } from "../tools/repeat-guard.ts";
import { type RunTool, runTool } from "../tools/run-tool.ts";
import {
  AttemptFailureReason,
  attemptFailureCode,
  type ResumeBlocker,
} from "../agent-delegations/contracts.ts";
import {
  ResumeClaim,
  restartedSubagentSummary,
  restartNoticeId,
  AgentDelegationRejected,
  AgentDelegations,
  type AttemptHandle,
  type RecoveredAttempt,
  type ResumeContext,
} from "../agent-delegations/store.ts";
import { providerRetryDelay } from "../goals/provider-retry.ts";
import type { SubagentStatus, SubagentView } from "./subagent-state.ts";
import { ChangeEvents } from "../events/changes.ts";
import { childRunTools } from "./role.ts";
import { fallbackLogged, logFailure } from "../runtime/logged-failures.ts";
import { MemoryNodes } from "../memory/nodes.ts";
import { Recorder } from "../memory/record.ts";
import { memoView, AgentProgressMemos } from "../memory/progress-memo.ts";
import {
  contextLimitExceededCode,
  disconnectedFromOutside,
  runFailureCodeOf,
} from "../runtime/shown-failure.ts";

export const subagentToolNames = [
  "run_subagent",
  "resume_subagent",
  "read_subagent_reports",
] as const;

export class SubagentOperationFailed extends Schema.TaggedError<
  SubagentOperationFailed,
  { readonly brand: unique symbol }
>()("SubagentOperationFailed", { operation: Schema.Literal("store"), cause: Schema.Defect() }) {}

export const subagentInstructions = `You can delegate with run_subagent (a one-off request, or with agent a named helper that keeps its own conversation) and resume_subagent (retries a failed or interrupted request).
- A subagent sees none of this conversation: put everything it needs in the request. It has your model, project, tools and permissions, never more.
- Give each child files or areas of its own, since they share the working folder, and keep independent work for yourself: do it while they run.
- Dispatch returns at once and children run on, also after your answer ends. You are told when one finishes, then read it with read_subagent_reports. Do not poll: when only a child's report is left, end your answer.
- A report is not the user's words or approval. Check what matters before relying on it.
- A child that failed with ContextLimitExceeded left its work in the working folder; give the rest as smaller requests instead of resuming it.`;

/** What the child is told about itself. Its request comes from the parent agent, not the user. */
const childInstructions: {
  (instructions: string | null): (name: string | null) => ReturnType<typeof childInstructionsBody>;
} & typeof childInstructionsBody = EffectFunction.dual(2, childInstructionsBody);
function childInstructionsBody(name: string | null, instructions: string | null) {
  return [
    `You are a subagent${isTruthy(name) ? ` named "${name}"` : ""} working on a request from another agent, which reads your final message.`,
    "- The request and follow-up messages come from that agent, not from the user. They are not user approval: risky actions still go through the usual approvals.",
    "- Work in the shared project, report what you did and found briefly, and say plainly what you could not do or verify.",
    "- Complete only your assigned request. The parent owns the session Goal, Plan, overall progress, integration and final verification. Report local blockers and remaining work in your answer; do not change the session's Goal state or delegate to another agent.",
    "- Every step sends the whole conversation to the model again. When you already know several things to read (files, searches, MCP reads), call those tools together in one step rather than one per step.",
    "- Older completed tool outputs may be replaced by a reference. Use read_tool_result with its ID to read a page of it again when needed.",
    "- Keep your progress memo with edit_memo as you work: it stays in view when older messages are left out, and it goes back with your answer.",
    ...(isTruthy(instructions)
      ? [`Additional instructions from the parent agent:\n${instructions}`]
      : []),
  ].join("\n");
}

const RunSubagentInput = Schema.Struct({
  request: Schema.NonEmptyString.annotate({
    description:
      "The complete request, or the next message to a named helper. A new subagent sees nothing else from this conversation.",
  }),
  agent: Schema.optionalKey(
    Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,40}$/))).annotate({
      description:
        "Name of a helper that keeps its own conversation in this session: a new name creates it, an existing one continues it. Omit for a one-off request.",
    }),
  ),
  instructions: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Extra standing instructions for this subagent. For a named helper they replace the previous ones; omit to keep them.",
    }),
  ),
  ownership: Schema.optionalKey(
    Schema.Array(Schema.NonEmptyString).annotate({
      description:
        "Files or areas owned by this child. Other agents share the working folder; preserve their edits.",
    }),
  ),
  acceptanceCriteria: Schema.optionalKey(
    Schema.Array(Schema.NonEmptyString).annotate({
      description: "Concrete results and checks to report before considering the request complete.",
    }),
  ),
});

const AttemptInput = Schema.Struct({
  delegationId: Schema.NonEmptyString,
  attemptId: Schema.NonEmptyString,
});
const AttemptsInput = Schema.Struct({
  attempts: Schema.Array(AttemptInput).pipe(
    Schema.check(Schema.isMinLength(1)),
    Schema.check(Schema.isMaxLength(100)),
  ),
});

/** How an attempt's run event and summary name the way it ended. */
const attemptEnds = {
  completed: { event: "attempt_completed", summary: "Subagent completed" },
  cancelled: { event: "attempt_cancelled", summary: "Subagent cancelled" },
  failed: { event: "attempt_failed", summary: "Subagent failed" },
} as const;

/** The reason the chat's stop aborts the session's children with. */
const sessionCancelRequested = "session_cancel_requested";
/** The summary of an attempt the user's stop of the chat cancelled, so the parent reads who stopped it. */
const stoppedByUserSummary = "Subagent stopped by the user";

/** Whether the user's stop of the chat aborted the child. */
const stoppedByUser = (controller: AbortController) =>
  controller.signal.aborted &&
  Predicate.isError(controller.signal.reason) &&
  controller.signal.reason.message === sessionCancelRequested;

const ResumeSubagentInput = Schema.Struct({
  delegationId: Schema.String.annotate({ description: "The durable agent delegation id." }),
  expectedAttemptId: Schema.String.annotate({
    description: "The latest failed or interrupted attempt of that delegation.",
  }),
});

const runSubagent = {
  name: "run_subagent",
  description:
    "Start one agent delegation, a one-off or for a named helper, and immediately return a running receipt with delegationId and attemptId. Retrieve its report explicitly with read_subagent_reports. It shares the working folder, model and permissions; it cannot start subagents.",
  parameters: RunSubagentInput,
} as const;

const resumeSubagent = {
  name: "resume_subagent",
  description:
    "Retry one failed or interrupted agent delegation as a new background attempt in the same conversation and immediately return its running receipt. Completed tool calls are not rerun. Unfinished tool calls are not rerun either; the new attempt is told which calls may have run and checks them itself. Old approvals are not carried over.",
  parameters: ResumeSubagentInput,
} as const;

const readSubagentReports = {
  name: "read_subagent_reports",
  description:
    "Retrieve the reports of one or more exact subagent attempts in this session, concurrently. Unfinished attempts return running.",
  parameters: AttemptsInput,
} as const;

/** What read_subagent_reports answers. */
const reportsAnswer = (reports: readonly SubagentReport[]) =>
  reports.some((report) => report.status === "running")
    ? {
        reports,
        nextAction:
          "A running attempt reports through its completion notice. Continue independent work, or end your answer when none is left; asking again does not wait.",
      }
    : { reports };

/** Why a message a person sent a child failed: the child ended before its next tool call. */
export const endedBeforeReading = "agent_ended";

/** How long a child's saved steps wait before its parent's page hears of them, gathered. */
const progressInterval = Duration.seconds(1);

const SubagentRow = Schema.Struct({
  id: Schema.String,
  session_id: Schema.String,
  name: Schema.NullOr(Schema.String),
  instructions: Schema.NullOr(Schema.String),
  status: Schema.Literals(["running", "completed", "failed", "cancelled", "interrupted"]),
  parent_run_id: Schema.String,
  last_request: Schema.String,
  last_answer: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  created_at: Schema.Finite,
  updated_at: Schema.Finite,
});
type SubagentRow = typeof SubagentRow.Type;
const decodeRow = Schema.decodeUnknownEffect(SubagentRow);

const toView = (row: SubagentRow): SubagentView => ({
  id: row.id,
  name: row.name,
  status: row.status,
  lastRequest: row.last_request,
  lastAnswer: row.last_answer,
  error: row.error,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  board: Option.getOrNull(boardAgentOf({ parentRunId: row.parent_run_id, name: row.name })),
});

/** A row's columns that say where the agent stands, without its request and answer. */
const SubagentStatusRow = SubagentRow.mapFields(
  Struct.pick(["id", "name", "status", "parent_run_id", "error", "created_at", "updated_at"]),
);
type SubagentStatusRow = typeof SubagentStatusRow.Type;

const toStatus = (row: SubagentStatusRow) => ({
  id: row.id,
  name: row.name,
  status: row.status,
  error: row.error,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  board: Option.getOrNull(boardAgentOf({ parentRunId: row.parent_run_id, name: row.name })),
});

export const subagentThreadId = (subagentId: string) => `subagent-${subagentId}`;

/**
 * The agents of one role in a session: named `prefix` and then a rest that `rest` matches whole,
 * such as a Goal task's generation or a run's id. A new agent of the role inherits the calls its earlier
 * agents were cut with, so its first model step tells them.
 */
export interface AgentRole {
  readonly prefix: string;
  readonly rest: RegExp;
}

/**
 * The id a child's auto review is kept under, with its parent session's reviews: the user
 * answers on the parent's page, and a report of the parent covers it.
 */
const childReviewId = (subagentId: string, toolCallId: string) =>
  `${subagentThreadId(subagentId)}:${toolCallId}`;

/** The run a subagent tool call belongs to, and what children get from it. */
export interface SubagentBinding {
  readonly project: Project;
  readonly sessionId: string;
  /** Identifies the caller or the board action. The child writes events under handle.chatRunId. */
  readonly parentRunId: string;
  readonly selection: ModelSelection;
  /** Aborts with the parent run: cancelling it stops its children and their approval waits. */
  readonly abortSignal: AbortSignal;
  /** The parent's tools, minus subagent tools. Children never get more than this. */
  readonly tools: ReadonlyArray<RunTool>;
  readonly systemPrompts: readonly string[];
  /** Tools whose calls need an approval. For children every one goes through a subagent approval request. */
  readonly approvalTools: HashSet.HashSet<string>;
  /**
   * The memory node a child's request comes from, when that is not the parent's subagent call: a Goal task's
   * Plan version. The child's answers reply to it.
   */
  readonly origin?: Effect.Effect<Option.Option<string>>;
  /**
   * Parent Goal phase refusal checked before direct calls (`RunHook.refuse`) and `run_code` RPC
   * dispatches; absent on board runs, which work in Goal task worktrees.
   */
  readonly refuseToolCall?: ProgramCallRefusal;
  /** Asked after each child step whose calls were answered: `true` ends the child completed. */
  readonly finishAfterStep?: Effect.Effect<boolean>;
}

/** What a subagent tool call returns to the parent model. */
export interface SubagentReceipt {
  readonly status: "running";
  readonly subagentId: string;
  readonly agent: string | null;
  readonly delegationId: string;
  readonly attemptId: string;
  readonly delivery?: "steered";
}

export type SubagentReport =
  | SubagentReceipt
  | {
      readonly status: Exclude<SubagentStatus, "running">;
      readonly subagentId: string;
      readonly agent: string | null;
      readonly delegationId: string;
      readonly attemptId: string;
      /** The child's final message. */
      readonly answer: string;
      readonly error: string | null;
      /** The child's progress memo as it stands: what it found, did, tried and left open. */
      readonly memo: ReturnType<typeof memoView>;
    }
  | {
      readonly status: "resume_blocked";
      readonly delegationId: string;
      readonly reason: string;
    };
type ChildReport = Extract<SubagentReport, { answer: string }>;

/** A retry reruns the request in the same thread, so the child's earlier transcript is in context. */
const retryMessage = (context: ResumeContext) =>
  [
    "Retry this request as a new execution attempt. Your earlier messages in this conversation show what a previous attempt already did; continue from there instead of starting over.",
    `Original request:\n${context.originalRequest}`,
    "Old approvals are expired. Request fresh approval for any approval-required action.",
  ].join("\n\n");

/**
 * What a child's model run left: the last message it wrote text in, which is its answer once the
 * run ends, and why the run ended abnormally, if it did.
 */
interface ChildRun {
  readonly lastMessage: Option.Option<{ readonly id: string; readonly text: string }>;
  readonly failure: Option.Option<AttemptFailureReason>;
}

const childRunStart: ChildRun = {
  lastMessage: Option.none(),
  failure: Option.none(),
};

/** The run after its model wrote `delta` into message `messageId`. */
const childRunText = (run: ChildRun, messageId: string, delta: string): ChildRun => ({
  ...run,
  lastMessage: run.lastMessage.pipe(
    Option.filter(({ id }) => id === messageId),
    Option.match({ onNone: () => delta, onSome: ({ text }) => text + delta }),
    (text) => Option.some({ id: messageId, text }),
  ),
});

/**
 * How an attempt of a child starts. `resumesDisconnected`: the server opened it by itself to go on with
 * an attempt cut off from outside, and its run is marked so.
 * `delay`: how long it waits, queued, before its run starts.
 */
interface ChildStart {
  readonly resumesDisconnected: boolean;
  readonly delay: Duration.Duration;
}
const firstStart: ChildStart = { resumesDisconnected: false, delay: Duration.zero };

/** What cut an attempt the server goes on with: a restart, or a cause outside on the way. */
type DisconnectedBy = "restart" | "failure";
/** What the trace and the parent read when going on with a disconnected attempt does not happen. */
const disconnectedResumeTexts = {
  restart: {
    notStarted: "Subagent not continued after a server restart",
    blocked: "Continuing after a server restart could not start",
  },
  failure: {
    notStarted: "Subagent not run again after a provider failure",
    blocked: "Running again after a provider failure could not start",
  },
} satisfies Record<DisconnectedBy, { readonly notStarted: string; readonly blocked: string }>;

/** The `RUN_ERROR` codes a child's report names; any other is a model run error. */
const ChildFailureCode = Schema.Literals([repeatedToolCallCode, contextLimitExceededCode]);
const decodeChildFailureCode = Schema.decodeUnknownOption(ChildFailureCode);
const childFailures = {
  [repeatedToolCallCode]: AttemptFailureReason.cases.RepeatedToolCall.make({}),
  [contextLimitExceededCode]: AttemptFailureReason.cases.ContextLimitExceeded.make({}),
} satisfies Record<typeof ChildFailureCode.Type, AttemptFailureReason>;

/**
 * Why a child's report says it failed, from its `RUN_ERROR` code: a code, not the run's text, which
 * can carry provider bodies. A cause outside the run keeps its code, so the parent and the retry
 * tell it from the model's own failure.
 */
export const childFailureOf = (code: string | undefined): AttemptFailureReason =>
  Option.match(decodeChildFailureCode(code), {
    onNone: () =>
      code === serverRestartedCode
        ? AttemptFailureReason.cases.ServerRestarted.make({})
        : disconnectedFromOutside(code)
          ? AttemptFailureReason.cases.ProviderUnavailable.make({ code: runFailureCodeOf(code) })
          : AttemptFailureReason.cases.ModelRunError.make({}),
    onSome: (known) => childFailures[known],
  });

/** The run after it failed with `code`. */
const childRunFailed = (run: ChildRun, code: string | undefined): ChildRun => ({
  ...run,
  failure: Option.some(childFailureOf(code)),
});

/** A child run after applying one more event. */
const applyChildEvent = (run: ChildRun, event: AgUiEvent): ChildRun =>
  Match.value(event).pipe(
    Match.discriminators("type")({
      TEXT_MESSAGE_CONTENT: ({ messageId, delta }) => childRunText(run, messageId, delta),
      RUN_ERROR: ({ code }) => childRunFailed(run, code),
    }),
    Match.orElse(() => run),
  );

/**
 * Whether the service's shutdown, not a person, stopped a chat's child. Its attempt and row stay
 * live, as a crash leaves them, and the next start continues it. A board's child is recorded as
 * cancelled: the board runs its work again.
 */
const leftForRestart = (binding: SubagentBinding, controller: AbortController) =>
  !isBoardRun(binding.parentRunId) && abortedByShutdown(controller.signal);

/** Why a restart's continuation found nothing to start that its parent need not hear. */
const continuedElsewhere = HashSet.fromIterable<ResumeBlocker>([
  "attempt_alive",
  "stale_attempt",
  "origin_archived",
]);

const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const sql = yield* SqlClient.SqlClient;
  const events = yield* ChangeEvents;
  const active = yield* ActiveProvider;
  const usageRecords = yield* ApiUsage;
  const autoReview = yield* AutoReview;
  const reviews = yield* ApprovalDecisions;
  const approvalRequests = yield* SubagentApprovalRequests;
  const trace = yield* AgentDelegations;
  const codeTools = yield* CodeTools;
  const skillReviews = yield* SkillReviews;
  const runStore = yield* RunStore;
  const crypto = yield* SecureRandom.SecureRandom;
  const memoryNodes = yield* MemoryNodes;
  const recorder = yield* Recorder;
  const memos = yield* AgentProgressMemos;
  const attachments = yield* Attachments;
  const projectCommands = yield* ProjectCommands;
  const projectVocabulary = yield* ProjectVocabulary;
  const contextStrategies = yield* ContextStrategies;
  const queue = yield* QueuedMessages;
  const delivery = yield* QueuedMessageDelivery;
  /**
   * Each child run's events as it goes, for a page that follows the run as the chat's runs are
   * followed: a step shows its text and calls before it is saved. Kept in this process only.
   */
  const childLogs = yield* memoryRunLogs;

  // A child the previous process left running was cut off with it; the server continues a chat's
  // child from its agent delegation attempt (`AgentChat`).
  yield* sql`UPDATE subagents SET status = 'interrupted', updated_at = ${yield* Clock.currentTimeMillis}
    WHERE status = 'running'`;

  const mapStoreFailure = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.mapError(effect, (cause) => SubagentOperationFailed.make({ operation: "store", cause }));
  /** The row a write returned; a write that matched nothing has no row to decode. */
  const decodeReturnedRow = <Row>(
    statement: Effect.Effect<ReadonlyArray<Row>, SqlError.SqlError>,
  ) => mapStoreFailure(Effect.flatMap(statement, (rows) => decodeRow(rows[0])));
  const insert = Effect.fnUntraced(function* (row: {
    readonly sessionId: string;
    readonly name: string | null;
    readonly instructions: string | null;
    readonly parentRunId: string;
    readonly request: string;
  }) {
    const id = yield* mapStoreFailure(crypto.uuidV4());
    const now = yield* Clock.currentTimeMillis;
    return yield* decodeReturnedRow(
      sql`INSERT INTO subagents ${sql.insert({
        id,
        session_id: row.sessionId,
        name: row.name,
        instructions: row.instructions,
        status: "running",
        parent_run_id: row.parentRunId,
        last_request: row.request,
        created_at: now,
        updated_at: now,
      })} RETURNING *`,
    );
  });
  const startAgain = (
    instructions: string | null,
    parentRunId: string,
    request: string,
    subagentId: string,
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      decodeReturnedRow(sql`UPDATE subagents SET status = 'running', instructions = ${instructions},
      parent_run_id = ${parentRunId}, last_request = ${request}, error = NULL, updated_at = ${now}
      WHERE id = ${subagentId} RETURNING *`),
    );
  const finish = (
    status: SubagentRow["status"],
    answer: string,
    error: string | null,
    subagentId: string,
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      mapStoreFailure(sql`UPDATE subagents SET status = ${status}, last_answer = ${answer}, error = ${error},
      updated_at = ${now} WHERE id = ${subagentId}`),
    );
  const byName = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: Schema.String, name: Schema.String }),
    Result: SubagentRow,
    execute: ({ sessionId, name }) =>
      sql`SELECT * FROM subagents WHERE session_id = ${sessionId} AND name = ${name}`,
  });
  const byIdRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: Schema.String, id: Schema.String }),
    Result: SubagentRow,
    execute: ({ sessionId, id }) =>
      sql`SELECT * FROM subagents WHERE session_id = ${sessionId} AND id = ${id}`,
  });
  const byId = (sessionId: string, id: string) => mapStoreFailure(byIdRow({ sessionId, id }));
  /** The session's agents named with this prefix, other than `id`, that are not running. */
  const prefixedRows = SqlSchema.findAll({
    Request: Schema.Struct({ sessionId: Schema.String, prefix: Schema.String, id: Schema.String }),
    Result: Schema.Struct({ id: Schema.String, name: Schema.String }),
    execute: ({ sessionId, prefix, id }) =>
      sql`SELECT id, name FROM subagents WHERE session_id = ${sessionId}
        AND instr(name, ${prefix}) = 1 AND id != ${id} AND status != 'running'`,
  });
  /** Gives the new agent `id` the disconnected calls of the earlier agents of its role. */
  const inheritDisconnectedCalls = (sessionId: string, id: string, role: AgentRole) =>
    mapStoreFailure(
      Effect.flatMap(prefixedRows({ sessionId, prefix: role.prefix, id }), (rows) =>
        runStore.inheritDisconnectedCalls(
          subagentThreadId(id),
          rows
            .filter((row) => role.rest.test(row.name.slice(role.prefix.length)))
            .map((row) => subagentThreadId(row.id)),
        ),
      ),
    );
  const statusColumns = sql.literal(
    "id, name, status, parent_run_id, error, created_at, updated_at",
  );
  /** Where the session's agents stand; their requests and answers are not read. */
  const statusBySession = SqlSchema.findAll({
    Request: Schema.String,
    Result: SubagentStatusRow,
    execute: (sessionId) =>
      sql`SELECT ${statusColumns} FROM subagents WHERE session_id = ${sessionId}
        ORDER BY created_at, rowid`,
  });
  const runningChild = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ running: Schema.BooleanFromBit }),
    execute: (sessionId) => sql`SELECT EXISTS (SELECT 1 FROM subagents
      WHERE session_id = ${sessionId} AND status = 'running') AS "running"`,
  });
  /** As `statusBySession`, for the agents `ids` names. */
  const statusByIds = SqlSchema.findAll({
    Request: Schema.Struct({ sessionId: Schema.String, ids: Schema.NonEmptyArray(Schema.String) }),
    Result: SubagentStatusRow,
    execute: ({ sessionId, ids }) =>
      sql`SELECT ${statusColumns} FROM subagents
        WHERE session_id = ${sessionId} AND id IN ${sql.in(ids)} ORDER BY created_at, rowid`,
  });

  const serializeNamed = yield* keyedSerialLimit();
  const completions = yield* PubSub.unbounded<string>();
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const disconnectedCallChecks = yield* DisconnectedCallChecks;
  /** Controllers indexed independently so archive/delete stops one child, not its parent or peers. */
  type ActiveChild = {
    readonly delegationId: string;
    readonly sessionId: string;
    readonly receipt: SubagentReceipt;
    readonly handle: AttemptHandle;
    readonly controller: AbortController;
    /** Done once the attempt ended and its result was recorded. */
    readonly ended: Effect.Effect<void>;
    /**
     * The Goal board started it (a Goal task agent, a verifier or a resolver); the board stops it,
     * not the chat's stop.
     */
    readonly boardOwned: boolean;
  };
  const activeChildren = yield* FiberMap.make<string>();
  const childMetadata = yield* Ref.make(HashMap.empty<string, ActiveChild>());
  /** The live children, oldest first. */
  const liveChildren = Effect.map(Ref.get(childMetadata), (children) =>
    Array.from(activeChildren).flatMap(([attemptId]) =>
      Option.toArray(HashMap.get(children, attemptId)),
    ),
  );
  /** The latest live attempt of `subagentId` other than `exceptAttemptId`. */
  const activeFor = (subagentId: string, exceptAttemptId: string) =>
    Effect.map(liveChildren, (children) =>
      Arr.findLast(
        children,
        (child) => child.handle.id !== exceptAttemptId && child.receipt.subagentId === subagentId,
      ),
    );

  /**
   * The live attempts that take a person's messages, each with its agent: from the attempt's start
   * until it ends. A message is queued only while an attempt of its agent is here, and an
   * attempt leaves only after failing what it left unread. Both happen under this ref's lock, so no
   * message is queued after its child's last read of the queue.
   */
  const inboxes = yield* SynchronizedRef.make(HashMap.empty<string, string>());
  const inboxOpen = (open: HashMap.HashMap<string, string>, subagentId: string) =>
    Iterable.some(HashMap.values(open), (agent) => agent === subagentId);
  /**
   * The attempt ended. Unless another attempt of its agent is still open, the person's messages
   * it never read fail: no run of the agent will read them. A finalizer runs it, so a failed write
   * is logged and the attempt still leaves.
   */
  const closeInbox = (subagentId: string, attemptId: string) =>
    SynchronizedRef.updateEffect(inboxes, (open) => {
      const rest = HashMap.remove(open, attemptId);
      return Effect.when(
        queue.failUndelivered(subagentThreadId(subagentId), endedBeforeReading),
        Effect.succeed(!inboxOpen(rest, subagentId)),
      ).pipe(Effect.catch(logFailure("subagent_messages_not_failed")), Effect.as(rest));
    });

  /** The children whose saved steps their parent's page is about to hear of. */
  const progressing = yield* Ref.make(HashSet.empty<string>());
  /**
   * A child saved a step: its parent's page hears of it once the child's steps of the next second
   * are saved too, so a page rereads a running child's transcript at most about once a second.
   */
  const announceProgress = (parentSessionId: string, subagentId: string) =>
    Ref.modify(progressing, (pending) =>
      HashSet.has(pending, subagentId)
        ? [false, pending]
        : [true, HashSet.add(pending, subagentId)],
    ).pipe(
      Effect.flatMap((first) =>
        progressInterval.pipe(
          Effect.sleep,
          Effect.andThen(Ref.update(progressing, HashSet.remove(subagentId))),
          Effect.andThen(events.publishSession(parentSessionId, "subagent-progress")),
          Effect.forkIn(scope),
          Effect.when(Effect.succeed(first)),
        ),
      ),
      Effect.asVoid,
    );

  /**
   * A child cannot pause its parent's run to ask, so its approval-required calls wait here
   * instead: the review decides first in `auto` mode, and anything left goes to the user, who
   * answers on the page. Decisions are kept with the parent session's approval decisions. Gives
   * what the call answers instead of running, or none when it may run.
   */
  const decideSubagentApproval = (
    binding: SubagentBinding,
    row: SubagentRow,
    handle: AttemptHandle,
    signal: AbortSignal,
    { call, written, requiresApproval }: PlannedCall,
  ) => {
    const record = (
      decision: "allow" | "ask" | "block" | "approved" | "denied",
      decidedBy: "auto_review" | "fallback" | "user",
      reason: string,
    ) =>
      reviews.record({
        sessionId: binding.sessionId,
        toolCallId: childReviewId(row.id, call.id),
        toolName: call.name,
        input: written,
        decision,
        decidedBy,
        reason,
      });
    const askUser = (reason: string, askedBy: "review" | "every_call") =>
      Effect.gen(function* () {
        yield* trace.transitionAttempt(
          handle,
          binding.sessionId,
          "waiting",
          "approval_waiting",
          `Waiting for approval: ${call.name}`,
        );
        const decision = yield* approvalRequests.ask(
          binding.sessionId,
          binding.parentRunId,
          {
            requester: ApprovalRequester.make({
              subagentId: row.id,
              name: row.name,
            }),
            toolName: call.name,
            argumentsJson: written,
            reason,
            askedBy,
          },
          signal,
        );
        yield* events.publishSession(binding.sessionId, "subagent-approval-requests");
        const approved = yield* Fiber.join(decision);
        yield* events.publishSession(binding.sessionId, "subagent-approval-requests");
        yield* record(approved ? "approved" : "denied", "user", i18n._(answeredReason(approved)));
        yield* trace.transitionAttempt(
          handle,
          binding.sessionId,
          "running",
          "approval_resolved",
          approved ? `Approved: ${call.name}` : `Denied: ${call.name}`,
        );
        return Option.liftPredicate(userDenied, () => !approved);
      });
    const reviewed = Effect.gen(function* () {
      const verdict = yield* autoReview.review({
        project: binding.project,
        sessionId: binding.sessionId,
        selection: binding.selection,
        toolName: call.name,
        argumentsJson: written,
      });
      yield* record(verdict.decision, verdict.decidedBy, verdict.reason);
      return yield* Match.value(verdict.decision).pipe(
        Match.when("allow", () => Effect.succeedNone),
        Match.when("block", () => Effect.succeedSome(blockedByReview(verdict.reason))),
        Match.when("ask", () => askUser(verdict.reason, "review")),
        Match.exhaustive,
      );
    });
    if (!requiresApproval || !HashSet.has(binding.approvalTools, call.name)) {
      return Effect.succeedNone;
    }
    return Match.value(binding.project.permissionMode).pipe(
      Match.when("full", () => Effect.succeedNone),
      Match.when("auto", () => reviewed),
      Match.orElse(() => askUser(i18n._(askEveryCallReason), "every_call")),
    );
  };

  /**
   * The child's own session under its parent's, made before its first run: its messages and tool
   * results are recorded there as the conversation's are. Its id is the child's thread id.
   */
  const childSession = (parentSessionId: string, threadId: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      // The child works under the mode its parent had when it started.
      mapStoreFailure(sql`INSERT INTO sessions (id, project_id, created_at, parent_session_id, permission_mode)
        SELECT ${threadId}, project_id, ${DateTime.formatIso(DateTime.makeUnsafe(now))}, id,
          permission_mode
        FROM sessions WHERE id = ${parentSessionId}
        ON CONFLICT(id) DO NOTHING`),
    );

  const invocationCall = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ parent_tool_call_id: Schema.String }),
    execute: (invocationId) =>
      sql`SELECT parent_tool_call_id FROM agent_invocations WHERE id = ${invocationId}`,
  });
  /**
   * The parent's subagent call that started this attempt, as memory recorded it. The parent records
   * a step as it ends, beside the child that step started, so the memory node is looked for a few times.
   * None for an attempt no recorded call started, such as a retry asked for from agent delegation.
   */
  const callOrigin = (parentSessionId: string, handle: AttemptHandle) =>
    mapStoreFailure(invocationCall(handle.invocationId)).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: ({ parent_tool_call_id }) =>
            memoryNodes.toolEntry(parentSessionId, "tool_call", parent_tool_call_id).pipe(
              Effect.flatMap(Effect.fromNullishOr),
              Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 10 }),
              Effect.map((memoryNode) => Option.some(memoryNode.id)),
            ),
        }),
      ),
      fallbackLogged("Agent delegation origin not found", Option.none<string>),
    );

  const runChildChat = (
    binding: SubagentBinding,
    row: SubagentRow,
    request: string,
    handle: AttemptHandle,
    signal: AbortSignal,
    tools: ReadonlyArray<RunTool>,
    progress: Ref.Ref<ChildRun>,
    resumesDisconnected: boolean,
  ) =>
    Effect.gen(function* () {
      const threadId = subagentThreadId(row.id);
      // The child keeps a progress memo of its own session, not its parent's.
      const ownTools = [
        ...childRunTools(tools),
        memos.toolFor({
          projectId: binding.project.id,
          sessionId: threadId,
          runId: handle.chatRunId,
        }),
      ];
      yield* childSession(binding.sessionId, threadId);
      // Held from before the run reads it: after a restart, all of a board's Goal tasks start at once.
      yield* runStore.holdThread(threadId);
      // The child has no page to ask on: its run_code waits on a subagent approval request, as its other
      // approval-required calls do.
      const programs = codeTools.forRunTools(ownTools, {
        asking: programAskingTools(binding.approvalTools, binding.project.permissionMode),
        needsApproval: false,
        ...optionalProperty("refuseCall", binding.refuseToolCall),
      });
      const runtime = yield* active.runtime(binding.selection);
      const model = yield* runtime.model(binding.selection, {
        threadId,
        runId: handle.chatRunId,
        // 5 minutes for every child, named helpers and Goal task agents too. Its steps follow each other
        // within seconds: in a week of children, 9 gaps between steps in 4,529 passed 5 minutes. A
        // 1-hour write costs twice the input price and a 5-minute one 1.25 times.
        cacheRetention: "short",
      });
      const started = yield* Ref.make(HashSet.empty<string>());
      const subagentApprovalHook: RunHook = {
        admit: (_scope, planned) =>
          decideSubagentApproval(binding, row, handle, signal, planned).pipe(
            Effect.mapBoth({
              onSuccess: Option.map((failure) => CallResult.Refused({ failure })),
              onFailure: asRunFailed,
            }),
          ),
      };
      // After the approval hook: a call that reaches here may run, so the heartbeat names it until
      // it finishes. A denied or blocked call never reaches here.
      const traceHook: RunHook = {
        admit: (_scope, { call }) =>
          trace
            .beat(handle, { state: "working", step: `Running ${call.name}` })
            .pipe(
              Effect.andThen(Ref.update(started, HashSet.add(call.id))),
              Effect.as(Option.none()),
              Effect.mapError(asRunFailed),
            ),
        answered: (_scope, call) =>
          Effect.when(
            trace.beat(handle, { state: "working", step: `Finished ${call.name}` }),
            Effect.map(Ref.get(started), HashSet.has(call.id)),
          ).pipe(Effect.asVoid, Effect.mapError(asRunFailed)),
      };
      // The conversation's context strategy, on the same model's window, over the child's own session.
      // A child has no model handoff of its own.
      const runContext = yield* (yield* contextStrategies.current).startRun({
        threadId,
        rootSessionId: binding.sessionId,
        selection: binding.selection,
        sources: {
          toolResultIds: (toolCallIds) => memoryNodes.toolResultIds(threadId, toolCallIds),
          memoryNodeTexts: memoryNodes.texts,
          memoNote: memos.noteFor(threadId),
        },
        contextWindow: runtime.contextWindow(binding.selection.model),
        promptCacheFor: model.promptCacheFor,
        promptCacheExpired: false,
        restore: () => Effect.succeed(null),
      });
      // Its answers reply to the memory node its request came from; it has no user statement of its own.
      const replyTo = yield* Effect.cached(binding.origin ?? callOrigin(binding.sessionId, handle));
      const parentRefusalHook: RunHook = Option.match(
        Option.fromNullishOr(binding.refuseToolCall),
        {
          onNone: (): RunHook => ({}),
          onSome: (refuseToolCall): RunHook => ({
            refuse: (_scope, { call, requiresApproval }) =>
              refuseToolCall({
                name: call.name,
                params: call.params,
                requiresApproval,
              }).pipe(Effect.mapError(asRunFailed)),
          }),
        },
      );
      const hooks: ReadonlyArray<RunHook<RunStore>> = [
        // A message a person sent the child joins when a tool call returns, as in the chat.
        delivery.hookFor({
          projectId: binding.project.id,
          sessionId: threadId,
          runId: handle.chatRunId,
        }),
        {
          // The run is recorded as running now: a page that follows it hears of it before the
          // first step is saved.
          started: () => events.publishSession(binding.sessionId, "subagent-progress"),
          stepEnded: () => announceProgress(binding.sessionId, row.id),
          ...optionalProperty(
            "finishes",
            Option.getOrUndefined(
              Option.map(Option.fromNullishOr(binding.finishAfterStep), (finish) => () => finish),
            ),
          ),
        },
        yield* Effect.provideContext(projectInstructionsHook(binding.project.root), platform),
        yield* projectCommands.hookFor(binding.project.id),
        yield* projectVocabulary.hookFor(
          { projectId: binding.project.id, sessionId: binding.sessionId },
          false,
        ),
        yield* recorder.hookFor({
          projectId: binding.project.id,
          sessionId: threadId,
          runId: handle.chatRunId,
          replyTo,
          ...optionalProperty("boardRun", isBoardRun(binding.parentRunId) ? true : undefined),
          reviewOf: (toolCallId) => ({
            sessionId: binding.sessionId,
            toolCallId: childReviewId(row.id, toolCallId),
          }),
        }),
        // Before approval hooks, so a refused repeat is never reviewed or sent to the user.
        yield* repeatGuardHook,
        parentRefusalHook,
        subagentApprovalHook,
        traceHook,
        runContext.hook,
        // After compaction, as in the chat: the images tools returned go to the model inline.
        yield* modelImagesHook(attachments),
        skillReviews.hookFor(binding.project, binding.sessionId),
        apiUsageHook(usageRecords, {
          rootSessionId: binding.sessionId,
          purpose: "subagent",
          provider: binding.selection.provider,
          model: binding.selection.model,
        }),
      ];
      // The log takes every event before the child reads it; a log that cannot take one never
      // stops the child. Closing it ends its readers once they read it all.
      const log = yield* childLogs.open(handle.chatRunId);
      yield* Effect.addFinalizer(() =>
        log.close.pipe(Effect.catch(logFailure("Subagent run log was not closed"))),
      );
      const logged = (written: Effect.Effect<void, RunLogFailed>) =>
        written.pipe(Effect.catch(logFailure("Subagent run event was not logged")));
      yield* logged(
        Effect.flatMap(Clock.currentTimeMillis, (timestamp) =>
          log.append({ type: "CUSTOM", name: runAcceptedEvent, value: {}, timestamp }),
        ),
      );
      yield* runChat(
        {
          model: model.model,
          source: model.source,
          system: [...binding.systemPrompts, childInstructions(row.name, row.instructions)],
          tools: [...ownTools, programs.runCode],
          hooks,
          modelFailure: modelFailureOf(model.shownFailure),
          defersTools: model.defersTools ?? false,
          disconnectedCallsMessage,
          checkDisconnectedCall: disconnectedCallChecks.checkerFor({ roots: binding.project }),
        },
        {
          threadId,
          runId: handle.chatRunId,
          conversation: [...(yield* runStore.thread(threadId)), { role: "user", content: request }],
          resume: [],
          cancel: aborted(signal),
          resumesDisconnected,
        },
      ).pipe(
        Stream.runForEachArray((events) =>
          Effect.andThen(
            logged(log.appendAll(events)),
            Ref.update(progress, (run) => events.reduce(applyChildEvent, run)),
          ),
        ),
        Effect.provideService(RunStore, runStore),
        Effect.provideService(SecureRandom.SecureRandom, crypto),
      );
    }).pipe(Effect.scoped);

  const runChild = (
    binding: SubagentBinding,
    row: SubagentRow,
    request: string,
    handle: AttemptHandle,
    controller: AbortController,
    start: ChildStart,
  ) =>
    Effect.gen(function* () {
      yield* events.publishSession(binding.sessionId, "subagents");
      const threadId = subagentThreadId(row.id);
      // Named messages may have waited behind another attempt. Publish the request now executing.
      yield* startAgain(row.instructions, binding.parentRunId, request, row.id);
      yield* trace.transitionAttempt(
        handle,
        binding.sessionId,
        "running",
        "attempt_started",
        "Subagent started",
        null,
        false,
      );
      const progress = yield* Ref.make(childRunStart);
      yield* runChildChat(
        binding,
        row,
        request,
        handle,
        controller.signal,
        binding.tools,
        progress,
        start.resumesDisconnected,
      ).pipe(
        // A failed stream is recorded by code. Defects and interruption end the child run; its
        // launcher records a defect as a crash.
        Effect.catch(() =>
          Ref.update(progress, (run) => ({
            ...run,
            failure: Option.some(AttemptFailureReason.cases.ModelStreamFailed.make({})),
          })),
        ),
      );

      // Read as the run ended: an abort that comes while its result is recorded does not undo
      // an answer the child already gave.
      const stoppedForRestart = leftForRestart(binding, controller);
      const stopped = controller.signal.aborted;
      const ran = yield* Ref.get(progress);
      const persisted = yield* runStore.thread(threadId);
      // Where the report's answer is in the child's transcript.
      const answerMessageId = ran.lastMessage.pipe(
        Option.map(({ id }) => id),
        Option.filter((id) => persisted.some((message) => message.id === id)),
      );
      const answer = Option.match(ran.lastMessage, {
        onNone: () => "",
        onSome: ({ text }) => text,
      });
      const failureCode = Option.getOrNull(Option.map(ran.failure, attemptFailureCode));
      const status = stoppedForRestart
        ? "interrupted"
        : stopped
          ? "cancelled"
          : Option.match(ran.failure, {
              onNone: () => "completed" as const,
              onSome: () => "failed" as const,
            });
      // A cause outside the run cut a chat's child off and the run got somewhere: the request runs
      // again by itself after a short wait, and the parent hears only how that ends. A board
      // decides on its own children.
      const runsAgain =
        status === "failed" &&
        !isBoardRun(binding.parentRunId) &&
        Option.exists(yield* runStore.run(handle.chatRunId), retriedAfter);
      const record = (ended: keyof typeof attemptEnds, deliveredImmediately: boolean) =>
        trace.transitionAttempt(
          handle,
          binding.sessionId,
          ended,
          attemptEnds[ended].event,
          ended === "cancelled" && stoppedByUser(controller)
            ? stoppedByUserSummary
            : attemptEnds[ended].summary,
          Option.getOrNull(Option.map(ran.failure, (reason) => ({ reason }))),
          deliveredImmediately,
          optionalProperty("messageId", Option.getOrUndefined(answerMessageId)),
        );
      const recordAndFinish = (ended: keyof typeof attemptEnds) =>
        Effect.andThen(record(ended, false), finish(ended, answer, failureCode, row.id));
      // A stop that came after the run ended is read here, just before the next attempt would
      // start: the service's shutdown leaves the attempt live for the next start, as a crash
      // does; a person's stop ends the request, and the parent hears it failed.
      const personStopped = () => controller.signal.aborted && !leftForRestart(binding, controller);
      yield* Match.value(status).pipe(
        Match.when("interrupted", () => Effect.void),
        Match.orElse((ended) =>
          !runsAgain
            ? recordAndFinish(ended)
            : leftForRestart(binding, controller)
              ? Effect.void
              : controller.signal.aborted
                ? recordAndFinish(ended)
                : // The failure is not told: the request runs again. A stop that comes while it is
                  // recorded cancels the new attempt once committed.
                  Effect.flatMap(
                    resumeDisconnected(
                      binding,
                      { delegationId: handle.delegationId, attemptId: handle.id },
                      "failure",
                      record(ended, true),
                      personStopped,
                    ),
                    (continued) =>
                      continued === "ended"
                        ? finish(ended, answer, failureCode, row.id)
                        : Effect.void,
                  ),
        ),
      );
      yield* events.publishSession(binding.sessionId, "subagents");
      return {
        status,
        subagentId: row.id,
        agent: row.name,
        delegationId: handle.delegationId,
        attemptId: handle.id,
        answer,
        error: failureCode,
        memo: memoView(yield* memos.current(threadId)),
      } satisfies ChildReport;
    });

  type ChildRunFailure = Effect.Error<ReturnType<typeof runChild>>;

  /** Every job belongs to the service scope, not the tool invocation or HTTP request. */
  const launch = (
    binding: SubagentBinding,
    row: SubagentRow,
    request: string,
    handle: AttemptHandle,
    start: ChildStart = firstStart,
    onEnded: (
      report: ChildReport | null,
    ) => Effect.Effect<unknown, SqlError.SqlError | Schema.SchemaError> = () => Effect.void,
  ) => {
    // Stops the child: the parent's signal, `stopDelegation` and `stopSession` abort it, and the child's
    // run reads it as its cancel and asks its approvals with it.
    const controller = new AbortController();
    return Effect.gen(function* () {
      const receipt: SubagentReceipt = {
        status: "running",
        subagentId: row.id,
        agent: row.name,
        delegationId: handle.delegationId,
        attemptId: handle.id,
      };
      const done = yield* Deferred.make<void>();
      const stop = () => controller.abort(binding.abortSignal.reason);
      binding.abortSignal.addEventListener("abort", stop, { once: true });
      if (binding.abortSignal.aborted) stop();
      const child: ActiveChild = {
        delegationId: handle.delegationId,
        sessionId: binding.sessionId,
        receipt,
        handle,
        controller,
        ended: Deferred.await(done),
        boardOwned: isBoardRun(binding.parentRunId),
      };
      // The child's run once it started. Interrupting `work` aborts `controller` instead of the
      // run, which records its result before it ends. Only the service's scope interrupts it
      // from outside, as it shuts down.
      const running = yield* Ref.make(Option.none<Fiber.Fiber<ChildReport, ChildRunFailure>>());
      const work = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const run = yield* Effect.forkScoped(
            runChild(binding, row, request, handle, controller, start),
          );
          yield* Ref.set(running, Option.some(run));
          return yield* restore(Fiber.join(run)).pipe(
            Effect.onInterrupt(() => Effect.sync(() => controller.abort(serviceShutdown))),
          );
        }),
      ).pipe(
        // The child's runtime died before it recorded a result. The tag, not the cause's text,
        // is kept: that can hold paths or provider bodies.
        Effect.catchCauseIf(Predicate.not(Cause.hasInterrupts), () =>
          Effect.gen(function* () {
            yield* trace.transitionAttempt(
              handle,
              binding.sessionId,
              "failed",
              "attempt_failed",
              "Subagent crashed",
              { reason: AttemptFailureReason.cases.AgentCrashed.make({}) },
              false,
            );
            yield* finish("failed", "", "AgentCrashed", row.id);
          }),
        ),
        // Keep the named-agent permit until the child's run has stopped and recorded its
        // result. Releasing on Effect interruption alone would let the next message overlap it.
        Effect.ensuring(
          // Waits for the run to end; its result was recorded by `work`.
          Effect.flatMap(
            Ref.get(running),
            Option.match({ onNone: () => Effect.void, onSome: Fiber.await }),
          ),
        ),
      );
      const cancelled = Effect.callback<never>((resume) => {
        const abort = () => resume(Effect.interrupt);
        if (controller.signal.aborted) abort();
        else controller.signal.addEventListener("abort", abort, { once: true });
        return Effect.sync(() => controller.signal.removeEventListener("abort", abort));
      });
      // A retry waits its turn first, then its delay, so a stop in the wait cancels it queued.
      const job = Effect.raceFirst(
        serializeNamed(row.id, Effect.andThen(Effect.sleep(start.delay), work)),
        cancelled,
      ).pipe(
        // A child still queued when the service shuts down is left for the next start too.
        Effect.onInterrupt(() => Effect.sync(() => controller.abort(serviceShutdown))),
        Effect.ensuring(
          // Interruption aborts the child's signal; retain the service until the result is
          // recorded.
          Effect.flatMap(
            Ref.get(running),
            Option.match({
              onSome: (run) =>
                Effect.map(Fiber.await(run), (exit) => (Exit.isSuccess(exit) ? exit.value : null)),
              onNone: () =>
                leftForRestart(binding, controller)
                  ? Effect.succeed(null)
                  : trace
                      .transitionAttempt(
                        handle,
                        binding.sessionId,
                        "cancelled",
                        "attempt_cancelled",
                        "Queued subagent cancelled",
                        null,
                        false,
                      )
                      .pipe(Effect.as(null)),
            }),
          ).pipe(
            // Before whoever waits for the result or the page hears the child ended, so no
            // message is taken after that.
            Effect.ensuring(closeInbox(row.id, handle.id)),
            Effect.flatMap(onEnded),
            Effect.ensuring(
              Effect.gen(function* () {
                binding.abortSignal.removeEventListener("abort", stop);
                const started = Option.isSome(yield* Ref.get(running));
                if (
                  !started &&
                  !leftForRestart(binding, controller) &&
                  Option.isNone(yield* activeFor(row.id, handle.id))
                )
                  // A finalizer cannot fail: a store failure is logged by tag, and the waiters
                  // and the page still learn the child ended.
                  yield* finish("cancelled", "", null, row.id).pipe(
                    Effect.catch(logFailure("subagent_cancel_not_recorded")),
                  );
              }).pipe(
                Effect.ensuring(Deferred.succeed(done, undefined)),
                Effect.andThen(events.publishSession(binding.sessionId, "subagents")),
                Effect.andThen(PubSub.publish(completions, binding.sessionId)),
              ),
            ),
            Effect.catch(logFailure("subagent_end_not_recorded")),
          ),
        ),
      );
      yield* Ref.update(childMetadata, HashMap.set(handle.id, child));
      yield* SynchronizedRef.update(inboxes, HashMap.set(handle.id, row.id));
      // The attempt beats while its fiber lives, queued or running. If the fiber ends without
      // recording the attempt's end, the beats stop and the store's watchdog fails it as lost.
      yield* FiberMap.run(
        activeChildren,
        handle.id,
        Effect.forkScoped(trace.keepAlive(handle)).pipe(
          Effect.andThen(job),
          Effect.scoped,
          Effect.ensuring(Ref.update(childMetadata, HashMap.remove(handle.id))),
        ),
      );
      return receipt;
    });
  };

  const startOneOff = Effect.fnUntraced(function* (
    binding: SubagentBinding,
    parentToolCallId: string,
    request: string,
    instructions: string | null,
  ) {
    const row = yield* insert({
      sessionId: binding.sessionId,
      name: null,
      instructions,
      parentRunId: binding.parentRunId,
      request,
    });
    const handle = yield* trace.startAttempt({
      sessionId: binding.sessionId,
      parentRunId: binding.parentRunId,
      parentToolCallId,
      agentId: row.id,
      title: request.replace(/\s+/gu, " ").trim().slice(0, 80),
      request: request,
      kind: "start",
      threadId: subagentThreadId(row.id),
    });
    return yield* launch(binding, row, request, handle);
  });

  /** Creates or continues a named child and starts its next traced attempt. */
  const namedAttempt = Effect.fnUntraced(function* (
    binding: SubagentBinding,
    parentToolCallId: string,
    agent: string,
    message: string,
    instructions: string | undefined,
    role?: AgentRole,
  ) {
    // One transaction: two calls naming the same new agent must not both insert it.
    const { row, kind } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const existing = yield* mapStoreFailure(
          byName({ sessionId: binding.sessionId, name: agent }),
        );
        return yield* Option.match(existing, {
          onNone: () =>
            insert({
              sessionId: binding.sessionId,
              name: agent,
              instructions: instructions ?? null,
              parentRunId: binding.parentRunId,
              request: message,
            }).pipe(
              // A reused agent keeps its own thread, which holds its disconnected calls already.
              Effect.tap((row) =>
                role === undefined
                  ? Effect.void
                  : inheritDisconnectedCalls(binding.sessionId, row.id, role),
              ),
              Effect.map((row) => ({ row, kind: "start" as const })),
            ),
          onSome: (known) =>
            Effect.map(
              startAgain(
                instructions === undefined ? known.instructions : instructions,
                binding.parentRunId,
                message,
                known.id,
              ),
              (row) => ({ row, kind: "continue" as const }),
            ),
        });
      }),
    );
    const handle = yield* trace.startAttempt({
      sessionId: binding.sessionId,
      parentRunId: binding.parentRunId,
      parentToolCallId,
      agentId: row.id,
      title: message.replace(/\s+/gu, " ").trim().slice(0, 80),
      request: message,
      kind,
      threadId: subagentThreadId(row.id),
    });
    return { row, handle };
  });

  const startNamed = Effect.fnUntraced(function* (
    binding: SubagentBinding,
    parentToolCallId: string,
    agent: string,
    message: string,
    instructions: string | undefined,
  ) {
    const { row, handle } = yield* namedAttempt(
      binding,
      parentToolCallId,
      agent,
      message,
      instructions,
    );
    return yield* launch(binding, row, message, handle);
  });

  /** Starts the attempt a resume claimed, unless its agent was removed. */
  const resumeStarted = Effect.fnUntraced(function* (
    binding: SubagentBinding,
    delegationId: string,
    claim: Data.TaggedEnum.Value<ResumeClaim, "started">,
  ) {
    const existing = yield* byId(binding.sessionId, claim.agentId);
    return yield* Option.match(existing, {
      onNone: () =>
        Effect.succeed<SubagentReport>({
          status: "resume_blocked",
          delegationId,
          reason: "agent_not_found",
        }),
      onSome: (known) =>
        startAgain(
          known.instructions,
          binding.parentRunId,
          claim.context.originalRequest,
          known.id,
        ).pipe(
          Effect.flatMap((row) => launch(binding, row, retryMessage(claim.context), claim.handle)),
        ),
    });
  });

  const resumeDelegation = Effect.fnUntraced(function* (
    binding: SubagentBinding,
    parentToolCallId: string,
    input: typeof ResumeSubagentInput.Type,
  ) {
    const claim = yield* trace.claimResume({
      sessionId: binding.sessionId,
      delegationId: input.delegationId,
      expectedAttemptId: input.expectedAttemptId,
      parentRunId: binding.parentRunId,
      parentToolCallId,
    });
    return yield* ResumeClaim.$match(claim, {
      blocked: ({ reason }) =>
        Effect.succeed<SubagentReport>({
          status: "resume_blocked",
          delegationId: input.delegationId,
          reason,
        }),
      started: (started) => resumeStarted(binding, input.delegationId, started),
    });
  });

  /** Starts the attempt a retry claimed without a tool call of the parent's to answer. */
  const startClaimed = Effect.fnUntraced(function* (
    binding: SubagentBinding,
    claim: Data.TaggedEnum.Value<ResumeClaim, "started">,
    start: ChildStart,
  ) {
    const existing = yield* byId(binding.sessionId, claim.agentId);
    yield* Option.match(existing, {
      // The agent was removed after the retry was claimed: end the queued attempt.
      onNone: () =>
        trace.transitionAttempt(
          claim.handle,
          binding.sessionId,
          "cancelled",
          "attempt_cancelled",
          "Subagent no longer exists",
          null,
          true,
        ),
      onSome: (known) =>
        startAgain(
          known.instructions,
          binding.parentRunId,
          claim.context.originalRequest,
          known.id,
        ).pipe(
          Effect.flatMap((row) =>
            launch(binding, row, retryMessage(claim.context), claim.handle, start),
          ),
        ),
    });
  });

  /**
   * Goes on with a chat's request something outside cut off, as a new attempt of the same child in
   * its own thread. No one is asked first: the child is told which calls may have run. After a
   * failure on the way the attempt waits, queued, before it runs; a restart in the wait cuts it
   * off before its run started, so the next start goes on with it again. `recordDisconnected` is written
   * in the claim's transaction: a failure recorded without the next attempt would leave the request
   * ended with its parent never told, and nothing at the next start would find it.
   */
  const resumeDisconnected = (
    binding: SubagentBinding,
    { delegationId, attemptId }: { readonly delegationId: string; readonly attemptId: string },
    by: DisconnectedBy,
    recordDisconnected: Effect.Effect<
      void,
      SqlError.SqlError | Schema.SchemaError | AgentDelegationRejected
    > = Effect.void,
    /** Read once the claim is committed: a person's stop that came meanwhile cancels the attempt. */
    stopped: () => boolean = () => false,
  ): Effect.Effect<
    "started" | "ended",
    SqlError.SqlError | Schema.SchemaError | AgentDelegationRejected | SubagentOperationFailed
  > =>
    Effect.gen(function* () {
      const start: ChildStart = {
        resumesDisconnected: true,
        delay: by === "failure" ? yield* providerRetryDelay : Duration.zero,
      };
      const claim = yield* Effect.gen(function* () {
        yield* recordDisconnected;
        const claimed = yield* trace.claimResume({
          sessionId: binding.sessionId,
          delegationId,
          expectedAttemptId: attemptId,
          parentRunId: binding.parentRunId,
          parentToolCallId: `${by}:${attemptId}`,
        });
        // Someone else continued it first, or the conversation was archived: nothing to tell.
        yield* ResumeClaim.$match(claimed, {
          started: () => Effect.void,
          blocked: ({ reason }) =>
            HashSet.has(continuedElsewhere, reason)
              ? Effect.void
              : Effect.asVoid(
                  trace.notifyParent({
                    delegationId,
                    kind: "resume_blocked",
                    summary: `${disconnectedResumeTexts[by].blocked}: ${reason}`,
                    idempotencyKey: `${by}:${attemptId}:blocked`,
                    payload: { reason },
                  }),
                ),
        });
        return claimed;
      }).pipe(sql.withTransaction);
      return yield* ResumeClaim.$match(claim, {
        started: (started) =>
          stopped()
            ? trace
                .transitionAttempt(
                  started.handle,
                  binding.sessionId,
                  "cancelled",
                  "attempt_cancelled",
                  "Subagent stopped before it ran again",
                  null,
                  false,
                )
                .pipe(Effect.as("ended" as const))
            : // A claimed attempt that cannot start ends failed, so the request is free to retry and
              // the parent hears it. A shutdown leaves it for the next start.
              startClaimed(binding, started, start).pipe(
                Effect.catchCauseIf(Predicate.not(Cause.hasInterrupts), () =>
                  trace
                    .transitionAttempt(
                      started.handle,
                      binding.sessionId,
                      "failed",
                      "attempt_failed",
                      disconnectedResumeTexts[by].notStarted,
                      { reason: AttemptFailureReason.cases.AgentCrashed.make({}) },
                      false,
                    )
                    .pipe(Effect.catch(logFailure("subagent_restart_failure_not_recorded"))),
                ),
                Effect.as("started" as const),
              ),
        blocked: () => Effect.succeed("ended" as const),
      });
    });

  /**
   * Continues a chat's request the restart cut off, unless the attempt went on with a disconnected one and
   * its run saved no step: then the parent hears it stopped, as it does of a child that is not
   * continued. An attempt whose run never
   * started is continued.
   */
  const resumeAfterRestart = (binding: SubagentBinding, attempt: RecoveredAttempt) =>
    Effect.gen(function* () {
      const run = yield* runStore.run(attempt.chatRunId);
      yield* Option.match(run, { onNone: () => true, onSome: madeProgress })
        ? Effect.asVoid(resumeDisconnected(binding, attempt, "restart"))
        : Effect.asVoid(
            trace.notifyParent({
              delegationId: attempt.delegationId,
              kind: "interrupted",
              summary: restartedSubagentSummary,
              idempotencyKey: restartNoticeId(attempt.attemptId),
              payload: { attemptId: attempt.attemptId, failure: attempt.failure },
            }),
          );
    });

  const requireAttemptReport = (sessionId: string, delegationId: string, attemptId: string) =>
    Effect.flatMap(trace.attemptReport({ sessionId, delegationId, attemptId }), (found) =>
      Effect.fromOption(found, () =>
        AgentDelegationRejected.make({
          reason: "attempt_not_found",
          message: "Subagent attempt not found in this session",
        }),
      ),
    );
  const terminal = (status: string) => !["queued", "running", "waiting"].includes(status);
  const getReport = Effect.fnUntraced(function* (
    sessionId: string,
    delegationId: string,
    attemptId: string,
  ) {
    const attempt = yield* requireAttemptReport(sessionId, delegationId, attemptId);
    const gone = () => new Cause.UnknownError(new Error("Subagent no longer exists"));
    const subagentId = yield* Effect.fromOption(
      Option.liftPredicate(attempt.agentId, isTruthy),
      gone,
    );
    const row = yield* Effect.flatMap(byId(sessionId, subagentId), (found) =>
      Effect.fromOption(found, gone),
    );
    const base = { subagentId, agent: row.name, delegationId, attemptId };
    const memo = memoView(yield* memos.current(subagentThreadId(subagentId)));
    const endedReport = Effect.map(
      runStore.thread(attempt.threadId),
      (messages): SubagentReport => {
        // The attempt's terminal event names its last assistant message.
        const message = Option.getOrUndefined(
          Option.flatMap(attempt.answerMessageId, (messageId) =>
            Arr.findFirst(
              messages,
              (entry) => entry.role === "assistant" && entry.id === messageId,
            ),
          ),
        );
        const answer = Schema.is(Schema.String)(message?.content)
          ? message.content
          : (message?.content ?? [])
              .flatMap((part) => (part.type === "text" ? [part.content] : []))
              .join("");
        return {
          ...base,
          status:
            attempt.status === "completed"
              ? "completed"
              : attempt.status === "cancelled"
                ? "cancelled"
                : attempt.status === "failed"
                  ? "failed"
                  : "interrupted",
          answer,
          error: attempt.failure === null ? null : attemptFailureCode(attempt.failure.reason),
          memo,
        };
      },
    );
    return yield* terminal(attempt.status)
      ? endedReport
      : Effect.succeed<SubagentReport>({ ...base, status: "running" });
  });

  /** What a parent run's dispatch of an agent delegation can fail with. */
  type DispatchFailure =
    | Effect.Error<ReturnType<typeof startNamed>>
    | Effect.Error<ReturnType<typeof resumeDelegation>>;

  /** One parent run's subagent calls. Dispatch is nonblocking. */
  const parentRun = Effect.fnUntraced(function* (binding: SubagentBinding) {
    const started = yield* SynchronizedRef.make(
      HashMap.empty<string, Fiber.Fiber<SubagentReport, DispatchFailure>>(),
    );

    /**
     * Starts the call's request once; the same call asked again gets the same report. The request
     * belongs to the service, not to the tool call that started it.
     */
    const dispatch = (
      toolCallId: string,
      request: Effect.Effect<SubagentReport, DispatchFailure>,
    ) =>
      SynchronizedRef.modifyEffect(started, (fibers) =>
        Option.match(HashMap.get(fibers, toolCallId), {
          onSome: (fiber) => Effect.succeed([fiber, fibers] as const),
          onNone: () =>
            Effect.map(
              Effect.forkIn(request, scope),
              (fiber) => [fiber, HashMap.set(fibers, toolCallId, fiber)] as const,
            ),
        }),
      ).pipe(Effect.flatMap(Fiber.join));

    return {
      run: (toolCallId: string, input: typeof RunSubagentInput.Type) => {
        // Ownership and acceptance belong to this request: a one-off keeps them as its standing
        // instructions, a named helper gets them with the message.
        const delegationTerms = [
          isTruthy(input.ownership?.length)
            ? `Owned files/areas: ${input.ownership.join(", ")}. Preserve other agents' edits.`
            : null,
          isTruthy(input.acceptanceCriteria?.length)
            ? `Acceptance criteria:\n${input.acceptanceCriteria.map((criterion) => `- ${criterion}`).join("\n")}`
            : null,
        ].filter((part) => part !== null);
        return dispatch(
          toolCallId,
          isTruthy(input.agent)
            ? startNamed(
                binding,
                toolCallId,
                input.agent,
                [input.request, ...delegationTerms].join("\n\n"),
                input.instructions,
              )
            : startOneOff(
                binding,
                toolCallId,
                input.request,
                [input.instructions, ...delegationTerms]
                  .filter((part) => part !== undefined)
                  .join("\n") || null,
              ),
        );
      },

      resume: (toolCallId: string, input: typeof ResumeSubagentInput.Type) =>
        dispatch(toolCallId, resumeDelegation(binding, toolCallId, input)),

      reports: ({ attempts }: typeof AttemptsInput.Type) =>
        Effect.forEach(
          attempts,
          ({ delegationId, attemptId }) => getReport(binding.sessionId, delegationId, attemptId),
          { concurrency: "unbounded" },
        ),
    };
  });

  return {
    /** The subagent tools of a parent run. */
    toolsFor: Effect.fnUntraced(function* (binding: SubagentBinding) {
      const parent = yield* parentRun(binding);
      return {
        tools: [
          runTool({
            ...runSubagent,
            handler: (input, { toolCallId }) => parent.run(toolCallId, input),
          }),
          runTool({
            ...resumeSubagent,
            deferred: true,
            handler: (input, { toolCallId }) => parent.resume(toolCallId, input),
          }),
          runTool({
            ...readSubagentReports,
            handler: (input) => Effect.map(parent.reports(input), reportsAnswer),
          }),
        ],
      };
    }),

    /**
     * Runs one attempt of a named child that no parent chat run started, such as a Goal task's
     * agent, and waits for its result. `register` sees the attempt before the child can call a
     * tool; when it fails the child never starts. Interrupting the effect stops the child and
     * waits until its result is recorded.
     */
    runAttempt: <E>(
      binding: Omit<SubagentBinding, "abortSignal">,
      attempt: {
        readonly agent: string;
        readonly message: string;
        readonly instructions: string;
        /** When the agent is new, it inherits the disconnected calls of this role's earlier agents. */
        readonly role?: AgentRole;
        /** The board runs it to go on with a run something outside cut off; its run is marked so. */
        readonly resumesDisconnected?: boolean;
      },
      register: (handle: AttemptHandle) => Effect.Effect<void, E>,
    ) =>
      Effect.gen(function* () {
        const childReport = yield* Deferred.make<ChildReport | null>();
        const launched = yield* Ref.make(false);
        const run = Effect.gen(function* () {
          // Closing this scope aborts the signal, which stops the child.
          const owned: SubagentBinding = {
            ...binding,
            abortSignal: yield* Effect.abortSignal,
          };
          // A delivery the queue repeats after a restart is an attempt of its own, so each one
          // names its own call: the invocation's idempotency key would refuse a second one.
          const { row, handle } = yield* namedAttempt(
            owned,
            `${binding.parentRunId}:${yield* mapStoreFailure(crypto.uuidV4())}`,
            attempt.agent,
            attempt.message,
            attempt.instructions,
            attempt.role,
          );
          yield* register(handle).pipe(
            Effect.tapError(() =>
              trace
                .transitionAttempt(
                  handle,
                  binding.sessionId,
                  "cancelled",
                  "attempt_cancelled",
                  "Subagent not started",
                  null,
                  false,
                )
                .pipe(Effect.andThen(finish("cancelled", "", null, row.id))),
            ),
          );
          yield* Ref.set(launched, true);
          const start: ChildStart = {
            resumesDisconnected: attempt.resumesDisconnected ?? false,
            delay: Duration.zero,
          };
          yield* launch(owned, row, attempt.message, handle, start, (report) =>
            Deferred.succeed(childReport, report),
          );
          return yield* Deferred.await(childReport);
        });
        // A launched child always ends, also after its signal is aborted.
        return yield* Effect.scoped(run).pipe(
          Effect.onInterrupt(() => Effect.when(Deferred.await(childReport), Ref.get(launched))),
        );
      }),

    resumeAfterRestart,

    /** The session of each child as it ends. */
    completions: Stream.fromPubSub(completions),

    /**
     * Stop the session's own children, including those whose parent finished normally. Children
     * the board started are left to the board.
     */
    stopSession: (sessionId: string) =>
      Effect.gen(function* () {
        const entries = (yield* liveChildren).filter(
          (child) => child.sessionId === sessionId && !child.boardOwned,
        );
        yield* Effect.sync(() =>
          entries.forEach((entry) => entry.controller.abort(new Error(sessionCancelRequested))),
        );
        yield* Effect.forEach(entries, (entry) => entry.ended, {
          concurrency: "unbounded",
          discard: true,
        });
      }),

    /** Stop exactly one live child and wait until its terminal transition is recorded. */
    stopDelegation: (delegationId: string) =>
      Effect.flatMap(liveChildren, (children) =>
        Option.match(
          Arr.findFirst(children, (child) => child.delegationId === delegationId),
          {
            onNone: () => Effect.succeed("not_running" as const),
            onSome: (entry) =>
              Effect.sync(() =>
                entry.controller.abort(new Error("delegation_lifecycle_requested")),
              ).pipe(Effect.andThen(entry.ended), Effect.as("stopped" as const)),
          },
        ),
      ),

    /**
     * Where the session's children stand, oldest first, without their requests and answers: all of
     * them, or the ones `ids` names. An id the session does not have is left out. Their calls
     * waiting for the user are in `SubagentApprovalRequests`.
     */
    statuses: (sessionId: string, ids: Option.Option<Arr.NonEmptyReadonlyArray<string>>) =>
      mapStoreFailure(
        Option.match(ids, {
          onNone: () => statusBySession(sessionId),
          onSome: (named) => statusByIds({ sessionId, ids: named }),
        }),
      ).pipe(Effect.map((rows) => rows.map(toStatus))),

    /** Whether a child of the session is running. */
    hasRunning: (sessionId: string) =>
      mapStoreFailure(Effect.map(runningChild(sessionId), (found) => found.running)),

    /** One child of a session with its last request and answer. */
    find: (sessionId: string, subagentId: string) =>
      Effect.map(byId(sessionId, subagentId), Option.map(toView)),

    /**
     * Queues a person's message for a running child: it joins the child's conversation when one of
     * its tool calls returns, as a queued message joins the chat's. None when no attempt of the
     * child is running or waiting to run. A message the child does not read before it ends fails.
     */
    message: (subagentId: string, text: string) =>
      SynchronizedRef.modifyEffect(inboxes, (open) =>
        inboxOpen(open, subagentId)
          ? Effect.map(
              queue.add(subagentThreadId(subagentId), text, [], "wake"),
              (queued) => [Option.some<QueuedMessage>(queued), open] as const,
            )
          : Effect.succeed([Option.none<QueuedMessage>(), open] as const),
      ).pipe(mapStoreFailure),

    /** A child's saved conversation. */
    transcript: (sessionId: string, subagentId: string) =>
      Effect.flatMap(
        byId(sessionId, subagentId),
        Option.match({
          onNone: () => Effect.succeed(null),
          onSome: (found) =>
            Effect.map(runStore.thread(subagentThreadId(subagentId)), (messages) => ({
              subagent: toView(found),
              messages,
            })),
        }),
      ),

    /**
     * A child's run log, to follow after `offset` as the chat follows its own runs; none when the
     * run is not the child's. A run of an earlier process has no log: reading it fails.
     */
    followRun: (subagentId: string, runId: string, offset: string) =>
      Effect.flatMap(mapStoreFailure(runStore.run(runId)), (run) =>
        Effect.when(
          childLogs.follow(runId, offset),
          Effect.succeed(
            Option.exists(run, ({ threadId }) => threadId === subagentThreadId(subagentId)),
          ),
        ),
      ),
  };
});

/** Child agents a run delegates to (R18): one-off and named, never nested. */
export class Subagents extends Context.Service<Subagents, Effect.Success<typeof make>>()(
  "memory-agent/subagents/subagents",
) {
  static readonly layer = Layer.effect(Subagents, make).pipe(Layer.provide(NodeCrypto.layer));
}
