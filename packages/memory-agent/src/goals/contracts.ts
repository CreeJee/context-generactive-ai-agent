import { Effect, HashSet, Iterable, Match, Predicate, Schema, SchemaTransformation } from "effect";
import {
  BoardAuthor,
  GoalTaskCounts,
  GoalTaskRisk,
  GoalTaskStatus,
  goalTaskContractFields,
  goalTaskSuspensionFields,
} from "./goal-task.ts";
import { jsonTagged, JsonTaggedUnion } from "../json-tagged-union.ts";

/**
 * Goal state, Plans and boards as the page reads and changes them. This module imports no
 * server code, so the browser bundle can use it; `goal-state.ts`, `board-edit-rules.ts` and `board.ts`
 * keep them.
 */

export const PlanStatus = Schema.Literals([
  "draft",
  "ready",
  "executing",
  "completed",
  "blocked",
  "closed",
]);
export type PlanStatus = typeof PlanStatus.Type;

/** A Plan without its Goal tasks, as boards show it. */
const PlanSummary = Schema.Struct({
  version: Schema.Int,
  status: PlanStatus,
  summary: Schema.String,
});
type PlanSummary = typeof PlanSummary.Type;

/** `GET /api/projects/:project/boards`: one conversation's Plan as a board, without its Goal tasks. */
export const ProjectBoard = Schema.Struct({
  sessionId: Schema.String,
  sessionTitle: Schema.NullOr(Schema.String),
  plan: PlanSummary,
  /** Goal tasks in each column. */
  counts: GoalTaskCounts,
  /** Whether the session's current Goal runs as an active Goal board. */
  boardRunning: Schema.Boolean,
  /** When the Plan was last saved. */
  updatedAt: Schema.String,
  /** The conversation's place among the project's Goals in the priority tree, from 0. */
  position: Schema.Finite,
  /** The Goal tasks of a running board that wait for the user's approval, in Plan order. */
  awaitingApproval: Schema.Array(
    Schema.Struct({ goalTaskId: Schema.String, title: Schema.String }),
  ),
});
export type ProjectBoard = typeof ProjectBoard.Type;

/**
 * Where the session's Goal is: plain chat, planning a Goal and its Plan, running the Plan on
 * its board, or completed.
 */
export const GoalPhase = Schema.Literals(["chat", "planning", "running", "completed"]);
export type GoalPhase = typeof GoalPhase.Type;

/** What the page asks of the Goal: plain chat, planning a Goal, or running the approved Plan. */
export const GoalPhaseMove = Schema.Literals(["chat", "goal", "run"]);
export type GoalPhaseMove = typeof GoalPhaseMove.Type;

/** Phases an older version saved: "goal", "plan" and "shaping" were planning, "execute" and "verify" running. */
const LegacyGoalPhase = Schema.Literals(["goal", "plan", "shaping", "execute", "verify"]);

export const GoalAction = Schema.Literals(["pause", "resume", "stop"]);
export type GoalAction = typeof GoalAction.Type;

export const OpenQuestion = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  blocking: Schema.Boolean,
});

export const VerificationStatus = Schema.Literals([
  "not_run",
  "passed",
  "failed",
  "invalid_hypothesis",
  "invalid_criterion",
  "inconclusive",
  "blocked",
]);
export type VerificationStatus = typeof VerificationStatus.Type;

const Verification = Schema.Struct({
  status: VerificationStatus,
  summary: Schema.String,
  evidence: Schema.Array(Schema.String),
  recoveryPhase: Schema.NullOr(Schema.Literals(["goal", "plan"])).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null)),
  ),
  updatedAt: Schema.NullOr(Schema.String),
});
export type Verification = typeof Verification.Type;

export const verificationDefault: Verification = {
  status: "not_run",
  summary: "",
  evidence: [],
  recoveryPhase: null,
  updatedAt: null,
};

/** An expected result's id. The planner keeps it while the expected result means the same thing. */
export const ExpectedResultId = Schema.String.pipe(
  Schema.check(Schema.isTrimmed(), Schema.isMinLength(1)),
).annotate({ identifier: "ExpectedResultId" });

/** One expected result of a Goal, named by an id that survives Goal edits. */
export const ExpectedResult = Schema.Struct({ id: ExpectedResultId, text: Schema.String });
export type ExpectedResult = typeof ExpectedResult.Type;

/** Where an expected result of the current Goal stands. */
export const ExpectedResultStatus = JsonTaggedUnion({
  /** No Goal task serves the expected result. */
  Unplanned: {},
  /** Goal tasks serving the expected result are not done yet. */
  InProgress: { pending: Schema.Array(Schema.String) },
  /**
   * Every Goal task serving the expected result is done and no verdict holds for it. `stale` when an
   * earlier verdict judged another text of the expected result or other Goal task work.
   */
  AwaitingVerification: { stale: Schema.Boolean },
  Met: { summary: Schema.String },
  NotMet: { summary: Schema.String },
});
export type ExpectedResultStatus = typeof ExpectedResultStatus.Type;

/** An expected result of the board's Goal and where it stands. */
const BoardExpectedResult = Schema.Struct({
  ...ExpectedResult.fields,
  status: ExpectedResultStatus,
});
type BoardExpectedResult = typeof BoardExpectedResult.Type;

/** Expected results whose ids are each used once. */
export const ExpectedResults = Schema.Array(ExpectedResult).check(
  Schema.makeFilter(
    (expectedResults) =>
      HashSet.size(
        HashSet.fromIterable(Iterable.map(expectedResults, (expectedResult) => expectedResult.id)),
      ) === expectedResults.length || "each expected result id is used once",
  ),
);

/**
 * Goals saved before expected results had ids hold bare texts; they read as `O1`, `O2`, … in order.
 */
const StoredExpectedResults = Schema.Array(Schema.Union([Schema.String, ExpectedResult])).pipe(
  Schema.decodeTo(
    Schema.Array(ExpectedResult),
    SchemaTransformation.transform({
      decode: (expectedResults): ReadonlyArray<ExpectedResult> =>
        expectedResults.map((expectedResult, index) =>
          Predicate.isString(expectedResult)
            ? { id: `O${index + 1}`, text: expectedResult }
            : expectedResult,
        ),
      encode: (expectedResults) => expectedResults,
    }),
  ),
);

const goalFields = {
  version: Schema.Int,
  statement: Schema.String,
  expectedResults: StoredExpectedResults,
  constraints: Schema.Array(Schema.String),
  nonGoals: Schema.Array(Schema.String),
  assumptions: Schema.Array(Schema.String),
  openQuestions: Schema.Array(OpenQuestion),
  evidence: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))),
  verification: Verification.pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(verificationDefault)),
  ),
  updatedAt: Schema.String,
} as const;

export const GoalArtifact = Schema.Struct({
  ...goalFields,
  status: Schema.Literals(["draft", "active", "paused", "completed", "failed"]),
});
export type GoalArtifact = typeof GoalArtifact.Type;

/** A Goal task's work: what a replan must leave alone for the Goal task to keep its progress. */
const goalTaskWorkFields = {
  id: Schema.String,
  title: Schema.String,
  description: Schema.String,
  dependsOn: Schema.Array(Schema.String),
  acceptanceCriteria: Schema.Array(Schema.String),
  ruleRefs: Schema.Array(Schema.String),
} as const;
export const GoalTaskWork = Schema.Struct(goalTaskWorkFields);
export type GoalTaskWork = typeof GoalTaskWork.Type;

export const goalTaskFields = {
  ...goalTaskWorkFields,
  expectedResults: Schema.Array(ExpectedResultId).annotate({
    description: "Ids of the current Goal expected results this Goal task serves.",
  }),
} as const;

const recordedEvidence = Schema.Array(Schema.String).pipe(
  Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
);

/** A Goal task as a Plan keeps it. */
export const keptGoalTaskFields = {
  ...goalTaskFields,
  // Goal tasks saved before Goal tasks named their expected results serve none.
  expectedResults: Schema.Array(ExpectedResultId).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  ...goalTaskContractFields,
  ...goalTaskSuspensionFields,
  status: GoalTaskStatus,
  evidence: recordedEvidence,
  /** How many splits the Goal task came from; absent means 0. Only the owner sets it. */
  splitDepth: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
} as const;

export const GoalTask = Schema.Struct(keptGoalTaskFields);
export type GoalTask = typeof GoalTask.Type;

const planFields = {
  version: Schema.Int,
  goalVersion: Schema.Int,
  summary: Schema.String,
  goalTasks: Schema.Array(GoalTask),
  risks: Schema.Array(Schema.String),
  openQuestions: Schema.Array(Schema.String),
  evidence: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))),
  verification: Verification.pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(verificationDefault)),
  ),
  updatedAt: Schema.String,
} as const;

export const PlanArtifact = Schema.Struct({
  ...planFields,
  status: PlanStatus,
});
export type PlanArtifact = typeof PlanArtifact.Type;

export const GoalHistoryEvent = Schema.Struct({
  sequence: Schema.Int,
  at: Schema.String,
  kind: Schema.Literals([
    "phase_changed",
    "goal_updated",
    "plan_updated",
    "plan_replanned",
    "progress_updated",
    "goal_paused",
    "goal_resumed",
    "goal_stopped",
    "verification_recorded",
    "verification_invalidated",
    "board_updated",
    "plan_closed",
  ]),
  detail: Schema.String,
});

const goalStateFields = {
  goal: Schema.NullOr(GoalArtifact),
  plan: Schema.NullOr(PlanArtifact),
  history: Schema.Array(GoalHistoryEvent),
  /**
   * The conversation waits at a ready Plan for review even when the permission mode approves it
   * (`/goal --stage`). Kept on `session_goal_states.stage_only`, never in a revision; false when absent.
   */
  stageOnly: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(false))),
};

/** The phase of a saved state; an older version saved a legacy one. */
export const StoredGoalPhase = Schema.Union([GoalPhase, LegacyGoalPhase]);
const StoredGoalState = Schema.Struct({ ...goalStateFields, phase: StoredGoalPhase });

/** A saved phase as today's phase. */
export const decodedPhase = (phase: typeof StoredGoalPhase.Type): GoalPhase =>
  Match.value(phase).pipe(
    Match.whenOr("goal", "plan", "shaping", () => "planning" as const),
    Match.whenOr("execute", "verify", () => "running" as const),
    Match.whenOr("chat", "planning", "running", "completed", (current) => current),
    Match.exhaustive,
  );

export const GoalState = StoredGoalState.pipe(
  Schema.decodeTo(
    Schema.toType(Schema.Struct({ ...goalStateFields, phase: GoalPhase })),
    SchemaTransformation.transform({
      decode: (stored) => ({ ...stored, phase: decodedPhase(stored.phase) }),
      encode: (state) => state,
    }),
  ),
);
export type GoalState = typeof GoalState.Type;

const GoalTaskText = Schema.String.pipe(
  Schema.check(Schema.isTrimmed(), Schema.isMinLength(1)),
).annotate({ identifier: "GoalTaskText" });

/** A Goal task the user adds; the owner gives it its id and status. */
export const GoalTaskDraft = Schema.Struct({
  title: GoalTaskText,
  description: Schema.String,
  dependsOn: Schema.Array(Schema.String),
  acceptanceCriteria: Schema.Array(Schema.String),
  ruleRefs: Schema.optionalKey(Schema.Array(Schema.String)),
  expectedResults: Schema.optionalKey(Schema.Array(ExpectedResultId)),
  boundaries: Schema.optionalKey(Schema.Array(Schema.String)),
  risk: Schema.optionalKey(GoalTaskRisk),
  requiredEvidence: Schema.optionalKey(Schema.Array(Schema.String)),
  developerDecision: Schema.optionalKey(Schema.String),
  // A tool that takes several Goal tasks states the shape once, as a JSON Schema definition.
}).annotate({ identifier: "GoalTaskDraft" });
export type GoalTaskDraft = typeof GoalTaskDraft.Type;

/** Fields the user changes on a Goal task. An absent key keeps the value; null clears a contract field. */
export const GoalTaskPatch = Schema.Struct({
  title: Schema.optionalKey(GoalTaskText),
  description: Schema.optionalKey(Schema.String),
  dependsOn: Schema.optionalKey(Schema.Array(Schema.String)),
  acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)),
  ruleRefs: Schema.optionalKey(Schema.Array(Schema.String)),
  expectedResults: Schema.optionalKey(Schema.Array(ExpectedResultId)),
  boundaries: Schema.String.pipe(Schema.Array, Schema.NullOr, Schema.optionalKey),
  risk: Schema.optionalKey(Schema.NullOr(GoalTaskRisk)),
  requiredEvidence: Schema.String.pipe(Schema.Array, Schema.NullOr, Schema.optionalKey),
  developerDecision: Schema.optionalKey(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "GoalTaskPatch" });
export type GoalTaskPatch = typeof GoalTaskPatch.Type;

const Index = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));

/** Wire commands from the Goal board. Goal task edits, Plan changes and closing a Plan share a version check. */
export const BoardEdit = JsonTaggedUnion({
  AddGoalTask: {
    planVersion: Schema.Int,
    goalTask: GoalTaskDraft,
    index: Schema.optionalKey(Index),
  },
  EditGoalTask: {
    planVersion: Schema.Int,
    goalTaskId: Schema.String,
    patch: GoalTaskPatch,
  },
  MoveGoalTask: { planVersion: Schema.Int, goalTaskId: Schema.String, index: Index },
  CancelGoalTask: { planVersion: Schema.Int, goalTaskId: Schema.String },
  /** Ends the Plan without completing it, for work that was finished elsewhere or is no longer wanted. */
  ClosePlan: { planVersion: Schema.Int },
});
export type BoardEdit = typeof BoardEdit.Type;

const GoalTaskPosition = Index.annotate({
  identifier: "GoalTaskPosition",
  description: "0-based position in the Plan's Goal task list.",
});

/** List fields of a Goal task that patch_items can append to or remove from. */
export const GoalTaskList = Schema.Literals([
  "dependsOn",
  "acceptanceCriteria",
  "ruleRefs",
  "expectedResults",
  "boundaries",
  "requiredEvidence",
]).annotate({ identifier: "GoalTaskList" });
export type GoalTaskList = typeof GoalTaskList.Type;

/** Changes to the content of an existing Goal task. */
export const GoalTaskEdit = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("edit"),
    goalTaskId: Schema.String,
    patch: GoalTaskPatch,
  }),
  Schema.Struct({
    action: Schema.Literal("patch_items"),
    goalTaskId: Schema.String,
    list: GoalTaskList,
    add: Schema.optionalKey(Schema.Array(GoalTaskText)),
    remove: Schema.optionalKey(Schema.Array(GoalTaskText)),
  }),
]);

/** A change to the Plan's composition or order, or an edit to one of its Goal tasks. */
const PlanEditItem = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("add"),
    // The model names the id so dependencies and later edits can refer to the new Goal task.
    goalTask: Schema.Struct(goalTaskFields),
    index: Schema.optionalKey(GoalTaskPosition),
  }),
  ...GoalTaskEdit.members,
  Schema.Struct({
    action: Schema.Literal("move"),
    goalTaskId: Schema.String,
    index: GoalTaskPosition,
  }),
  Schema.Struct({ action: Schema.Literal("remove"), goalTaskId: Schema.String }),
]);
export type PlanEditItem = typeof PlanEditItem.Type;

/** Changes to the Plan version the model read, applied in order and saved as its next version. */
export const PlanEdit = Schema.Struct({
  planVersion: Schema.Int,
  summary: Schema.optionalKey(GoalTaskText),
  status: Schema.optionalKey(Schema.Literals(["draft", "ready"])),
  risks: Schema.optionalKey(Schema.Array(Schema.String)),
  openQuestions: Schema.optionalKey(Schema.Array(Schema.String)),
  edits: Schema.optionalKey(Schema.Array(PlanEditItem).pipe(Schema.check(Schema.isMinLength(1)))),
});
export type PlanEdit = typeof PlanEdit.Type;

/** What a user asked of an executing Goal task; the planner resolves it. */
export const UserChange = JsonTaggedUnion({
  Edit: { patch: GoalTaskPatch },
  Cancel: {},
});
export type UserChange = typeof UserChange.Type;

export const UserChangeRequestStatus = Schema.Literals([
  "pending",
  "applied",
  "reassigned",
  "rejected",
]);

export const UserChangeRequest = Schema.Struct({
  id: Schema.Int,
  goalTaskId: Schema.String,
  planVersion: Schema.Int,
  change: UserChange,
  status: UserChangeRequestStatus,
  reason: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type UserChangeRequest = typeof UserChangeRequest.Type;

/**
 * What a person means by dragging a Goal task on the board. The board turns a drop into one of these;
 * the owner decides the Goal task's status from it.
 */
export const BoardIntent = JsonTaggedUnion({
  /** Same column: the Goal task takes the place of `at`, which ranks it in its Goal's queue. */
  Reorder: { goalTaskId: Schema.String, at: Schema.String },
  /** A blocked Goal task goes back on the queue with a fresh attempt record. */
  Requeue: { goalTaskId: Schema.String },
  Suspend: { goalTaskId: Schema.String },
  Resume: { goalTaskId: Schema.String },
  /** A Goal task the planner added, waiting for approval, may run; refusing it is `Cancel`. */
  Approve: { goalTaskId: Schema.String },
  /** A change to an executing Goal task, which the planner resolves. */
  ChangeRequest: { goalTaskId: Schema.String, patch: GoalTaskPatch },
  Cancel: { goalTaskId: Schema.String },
  /**
   * The Goal task leaves this Plan for another conversation's Plan of the same project, placed before
   * `at` there (or last). It keeps its contract, loses its dependencies and starts over there.
   */
  Transfer: {
    goalTaskId: Schema.String,
    toSessionId: Schema.String,
    at: Schema.NullOr(Schema.String),
  },
});
export type BoardIntent = typeof BoardIntent.Type;

/** A Goal task with the author of the latest revision that changed it, when one is recorded. */
export const BoardGoalTask = Schema.Struct({
  goalTask: GoalTask,
  lastChange: Schema.NullOr(
    Schema.Struct({ author: Schema.NullOr(BoardAuthor), at: Schema.String }),
  ),
});
export type BoardGoalTask = typeof BoardGoalTask.Type;

/** One saved revision that changed Goal tasks, newest first in the view. */
export const BoardRevision = Schema.Struct({
  revisionId: Schema.Int,
  at: Schema.String,
  /** Null for revisions saved before authors were recorded, or by phase and lifecycle saves. */
  author: Schema.NullOr(BoardAuthor),
  detail: Schema.String,
  goalTaskIds: Schema.Array(Schema.String),
});
export type BoardRevision = typeof BoardRevision.Type;

/** `GET /api/sessions/:session/board`: the Plan as a board and how it got there. */
export const GoalApproval = Schema.Struct({
  goalInstanceId: Schema.NonEmptyString,
  goalVersion: Schema.Int,
  planVersion: Schema.NullOr(Schema.Int),
  specVersion: Schema.NonEmptyString,
});
export type GoalApproval = typeof GoalApproval.Type;

export const BoardView = Schema.Struct({
  approval: Schema.optionalKey(GoalApproval),
  goalInstanceId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  goal: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ statement: Schema.String, status: GoalArtifact.fields.status })),
  ),
  stageOnly: Schema.optionalKey(Schema.Boolean),
  phase: Schema.optionalKey(StoredGoalPhase),
  plan: Schema.NullOr(PlanSummary),
  goalTasks: Schema.Array(BoardGoalTask),
  /** The current Goal's expected results, which Goal tasks name by id, each with where it stands. */
  expectedResults: Schema.Array(BoardExpectedResult),
  history: Schema.Array(BoardRevision),
  pendingChanges: Schema.Array(UserChangeRequest),
});
export type BoardView = typeof BoardView.Type;

/** A board change saved: the Goal state after it. */
export const BoardEditApplied = Schema.TaggedStruct("Applied", { state: GoalState }).pipe(
  jsonTagged,
);

/** A change to an executing Goal task, stored as a request the planner resolves. */
export const BoardEditRequested = Schema.TaggedStruct("Requested", {
  request: UserChangeRequest,
}).pipe(jsonTagged);

export const BoardEditResultCases = Schema.Union([BoardEditApplied, BoardEditRequested]);
/** Answer to a board change: the saved state, or the request stored for an executing Goal task. */
export type BoardEditResultCases = typeof BoardEditResultCases.Type;

/** Why a board change is refused: the Plan or the Goal task moved on. */
export const BoardEditRefusalReason = Schema.Literals([
  "plan_missing",
  "plan_closed",
  "plan_version_conflict",
  "goal_task_missing",
  "goal_task_finished",
  "goal_task_status_changed",
  "goal_task_transition_invalid",
  "goal_task_not_waiting",
  "goal_task_suspended",
  "goal_task_not_suspended",
  "goal_task_not_pending",
]);

const blockerFields = {
  detail: Schema.NonEmptyString,
  evidence: Schema.Array(Schema.NonEmptyString).pipe(Schema.check(Schema.isMinLength(1))),
};

/**
 * Why the server stops a continuation. The model recorded these once; a stored execution may
 * still hold any of them.
 */
export const GoalBlocker = Schema.Struct({
  reason: Schema.Literals([
    "user_decision",
    "permission",
    "external_dependency",
    "repeated_failure",
  ]),
  ...blockerFields,
});
export type GoalBlocker = typeof GoalBlocker.Type;

const executionFields = {
  runId: Schema.String,
  goalVersion: Schema.Int,
  planVersion: Schema.Int,
};

export const GoalExecutionState = JsonTaggedUnion({
  idle: {},
  running: executionFields,
  ready: executionFields,
  /**
   * A run cut off from outside whose Plan goes on. `retryAt` is the time of the provider retry it
   * was waiting for, or of the start that last decided to continue the Goal: the next start looks
   * only at the progress after it.
   */
  retrying: { ...executionFields, retryAt: Schema.Finite },
  blocked: {
    runId: Schema.String,
    reason: Schema.Literals([
      ...GoalBlocker.fields.reason.literals,
      "dependency_stalled",
      "server_restarted",
    ]),
    ...blockerFields,
  },
  stopped: {
    /** `state_reconciled`: the startup check repaired a Goal no transition makes, or one not running. */
    reason: Schema.Literals([
      "user",
      "run_failed",
      "goal_state_changed",
      "completed",
      "state_reconciled",
    ]),
  },
});
export type GoalExecutionState = typeof GoalExecutionState.Type;

/** A note the page shows beside the Goal state; see `GoalStates.display`. */
export const GoalDisplay = Schema.Literal("goal_task_reclassifying");
export type GoalDisplay = typeof GoalDisplay.Type;

export const GoalActionReason = Schema.Literals([
  "run_in_progress",
  "goal_missing",
  "goal_not_active",
  "goal_not_paused",
  "goal_terminal",
  "plan_not_ready",
  "plan_outdated",
  "spec_empty",
  "spec_impure",
]);
export type GoalActionReason = typeof GoalActionReason.Type;

export const GoalActionDecision = Schema.Union([
  Schema.Struct({
    allowed: Schema.Literal(true),
    intent: Schema.optionalKey(Schema.Literals(["start", "continue"])),
  }),
  Schema.Struct({ allowed: Schema.Literal(false), reason: GoalActionReason }),
]);
export type GoalActionDecision = typeof GoalActionDecision.Type;

/** What the page may ask of the Goal now: each move and each control, allowed or why not. */
export const GoalActions = Schema.Struct({
  moves: Schema.Record(GoalPhaseMove, GoalActionDecision),
  controls: Schema.Record(GoalAction, GoalActionDecision),
});
export type GoalActions = typeof GoalActions.Type;

/**
 * A wait still pending before the server runs again a run cut from outside, for the session's run
 * state: the disconnected run and when the run that goes on with it starts.
 */
export const ProviderRetryView = Schema.Struct({
  runId: Schema.String,
  retryAt: Schema.Finite,
});
export type ProviderRetryView = typeof ProviderRetryView.Type;
