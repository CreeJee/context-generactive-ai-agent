import { Effect, HashSet, Iterable, Match, Predicate, Schema, SchemaTransformation } from "effect";
import {
  BoardAuthor,
  CardCounts,
  CardRisk,
  CardStatus,
  cardContractFields,
  cardHoldFields,
  releasedCardKeys,
} from "./card.ts";
import { jsonTagged, JsonTaggedUnion, releasedTag } from "../json-tagged-union.ts";

/**
 * Workflow state, Plans and boards as the page reads and changes them. This module imports no
 * server code, so the browser bundle can use it; `workflow.ts`, `board-edit.ts` and `board.ts`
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

/** A Plan without its steps, as boards show it. */
const PlanSummary = Schema.Struct({
  version: Schema.Int,
  status: PlanStatus,
  summary: Schema.String,
});
type PlanSummary = typeof PlanSummary.Type;

/** `GET /api/projects/:project/boards`: one conversation's Plan as a board, without its cards. */
export const ProjectBoard = Schema.Struct({
  sessionId: Schema.String,
  sessionTitle: Schema.NullOr(Schema.String),
  plan: PlanSummary,
  /** Cards in each column. */
  counts: CardCounts,
  /** Whether the session's current Goal runs as an active kanban board. */
  kanbanActive: Schema.Boolean,
  /** When the Plan was last saved. */
  updatedAt: Schema.String,
  /** The conversation's place among the project's Goals in the priority tree, from 0. */
  rank: Schema.Finite,
  /** The cards of a running board that wait for the user's approval, in Plan order. */
  awaitingApproval: Schema.Array(Schema.Struct({ cardId: Schema.String, title: Schema.String })),
});
export type ProjectBoard = typeof ProjectBoard.Type;

/**
 * Where the session's workflow is: plain chat, planning a Goal and its Plan, running the Plan on
 * its board, or completed.
 */
export const WorkflowPhase = Schema.Literals(["chat", "planning", "running", "completed"]);
export type WorkflowPhase = typeof WorkflowPhase.Type;

/** What the page asks of the workflow: plain chat, planning a Goal, or running the approved Plan. */
export const WorkflowMove = Schema.Literals(["chat", "goal", "run"]);
export type WorkflowMove = typeof WorkflowMove.Type;

/** Phases an older version saved: "goal", "plan" and "shaping" were planning, "execute" and "verify" running. */
const LegacyWorkflowPhase = Schema.Literals(["goal", "plan", "shaping", "execute", "verify"]);

export const WorkflowAction = Schema.Literals(["pause", "resume", "stop"]);
export type WorkflowAction = typeof WorkflowAction.Type;

export const GoalQuestion = Schema.Struct({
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
export const ExpectedResultStatus = Schema.Union([
  /** No card serves the expected result. */
  Schema.TaggedStruct("Unplanned", {}).pipe(jsonTagged),
  /** Cards serving the expected result are not done yet. */
  Schema.TaggedStruct("InProgress", { pending: Schema.Array(Schema.String) }).pipe(jsonTagged),
  /**
   * Every card serving the expected result is done and no verdict holds for it. `stale` when an
   * earlier verdict judged another text of the expected result or other card work.
   */
  Schema.Struct({
    _tag: releasedTag({ tag: "AwaitingVerification", released: "AwaitingCheck" }),
    stale: Schema.Boolean,
  }).pipe(Schema.encodeKeys({ _tag: "type" })),
  Schema.TaggedStruct("Met", { summary: Schema.String }).pipe(jsonTagged),
  Schema.TaggedStruct("NotMet", { summary: Schema.String }).pipe(jsonTagged),
]).pipe(Schema.toTaggedUnion("_tag"));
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
  openQuestions: Schema.Array(GoalQuestion),
  evidence: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))),
  verification: Verification.pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(verificationDefault)),
  ),
  updatedAt: Schema.String,
} as const;

/** The name of a Goal's expected results that is stored and sent as releases know it. */
const releasedGoalKeys = { expectedResults: "outcomes" } as const;

export const GoalArtifact = Schema.Struct({
  ...goalFields,
  status: Schema.Literals(["draft", "active", "paused", "completed", "failed"]),
}).pipe(Schema.encodeKeys(releasedGoalKeys));
export type GoalArtifact = typeof GoalArtifact.Type;

/** A step's work: what a replan must leave alone for the step to keep its progress. */
const stepWorkFields = {
  id: Schema.String,
  title: Schema.String,
  description: Schema.String,
  dependsOn: Schema.Array(Schema.String),
  acceptanceCriteria: Schema.Array(Schema.String),
  ruleRefs: Schema.Array(Schema.String),
} as const;
export const StepWork = Schema.Struct(stepWorkFields);
export type StepWork = typeof StepWork.Type;

export const planStepFields = {
  ...stepWorkFields,
  expectedResults: Schema.Array(ExpectedResultId).annotate({
    description: "Ids of the current Goal expected results this step serves.",
  }),
} as const;

const recordedEvidence = Schema.Array(Schema.String).pipe(
  Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
);

/** A step as a Plan keeps it, by the names the code uses; `PlanStep` stores and sends it. */
export const keptStepFields = {
  ...planStepFields,
  // Steps saved before steps named their expected results serve none.
  expectedResults: Schema.Array(ExpectedResultId).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([])),
  ),
  ...cardContractFields,
  ...cardHoldFields,
  status: CardStatus,
  evidence: recordedEvidence,
  /** How many splits the card came from; absent means 0. Only the owner sets it. */
  splitDepth: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
} as const;

export const PlanStep = Schema.Struct(keptStepFields).pipe(Schema.encodeKeys(releasedCardKeys));
export type PlanStep = typeof PlanStep.Type;

const planFields = {
  version: Schema.Int,
  goalVersion: Schema.Int,
  summary: Schema.String,
  steps: Schema.Array(PlanStep),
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

export const LedgerEvent = Schema.Struct({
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
    "workflow_stopped",
    "verification_recorded",
    "verification_invalidated",
    "board_updated",
    "plan_closed",
  ]),
  detail: Schema.String,
});

const workflowStateFields = {
  goal: Schema.NullOr(GoalArtifact),
  plan: Schema.NullOr(PlanArtifact),
  ledger: Schema.Array(LedgerEvent),
  /**
   * The conversation waits at a ready Plan for review even when the permission mode approves it
   * (`/goal --stage`). Kept on `session_workflows.stage_only`, never in a revision; false when absent.
   */
  stageOnly: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(false))),
};

/** The phase of a saved state; an older version saved a legacy one. */
export const StoredWorkflowPhase = Schema.Union([WorkflowPhase, LegacyWorkflowPhase]);
const StoredWorkflowState = Schema.Struct({ ...workflowStateFields, phase: StoredWorkflowPhase });

/** A saved phase as today's phase. */
export const decodedPhase = (phase: typeof StoredWorkflowPhase.Type): WorkflowPhase =>
  Match.value(phase).pipe(
    Match.whenOr("goal", "plan", "shaping", () => "planning" as const),
    Match.whenOr("execute", "verify", () => "running" as const),
    Match.whenOr("chat", "planning", "running", "completed", (current) => current),
    Match.exhaustive,
  );

export const WorkflowState = StoredWorkflowState.pipe(
  Schema.decodeTo(
    Schema.toType(Schema.Struct({ ...workflowStateFields, phase: WorkflowPhase })),
    SchemaTransformation.transform({
      decode: (stored) => ({ ...stored, phase: decodedPhase(stored.phase) }),
      encode: (state) => state,
    }),
  ),
);
export type WorkflowState = typeof WorkflowState.Type;

const CardText = Schema.String.pipe(
  Schema.check(Schema.isTrimmed(), Schema.isMinLength(1)),
).annotate({ identifier: "CardText" });

/** A card the user adds; the owner gives it its id and status. */
export const CardDraft = Schema.Struct({
  title: CardText,
  description: Schema.String,
  dependsOn: Schema.Array(Schema.String),
  acceptanceCriteria: Schema.Array(Schema.String),
  ruleRefs: Schema.optionalKey(Schema.Array(Schema.String)),
  expectedResults: Schema.optionalKey(Schema.Array(ExpectedResultId)),
  boundaries: Schema.optionalKey(Schema.Array(Schema.String)),
  risk: Schema.optionalKey(CardRisk),
  requiredEvidence: Schema.optionalKey(Schema.Array(Schema.String)),
  developerDecision: Schema.optionalKey(Schema.String),
  // A tool that takes several cards states the shape once, as a JSON Schema definition.
}).annotate({ identifier: "CardDraft" });
export type CardDraft = typeof CardDraft.Type;

/** Fields the user changes on a card. An absent key keeps the value; null clears a contract field. */
export const CardPatch = Schema.Struct({
  title: Schema.optionalKey(CardText),
  description: Schema.optionalKey(Schema.String),
  dependsOn: Schema.optionalKey(Schema.Array(Schema.String)),
  acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)),
  ruleRefs: Schema.optionalKey(Schema.Array(Schema.String)),
  expectedResults: Schema.optionalKey(Schema.Array(ExpectedResultId)),
  boundaries: Schema.String.pipe(Schema.Array, Schema.NullOr, Schema.optionalKey),
  risk: Schema.optionalKey(Schema.NullOr(CardRisk)),
  requiredEvidence: Schema.String.pipe(Schema.Array, Schema.NullOr, Schema.optionalKey),
  developerDecision: Schema.optionalKey(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "CardPatch" });
export type CardPatch = typeof CardPatch.Type;

/** A draft and a patch as they are stored and sent; the model writes the names above. */
const SentCardDraft = CardDraft.pipe(Schema.encodeKeys(releasedCardKeys));
const SentCardPatch = CardPatch.pipe(Schema.encodeKeys(releasedCardKeys));

const Index = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));

/** A user's board change. `planVersion` is the Plan the user saw; a newer one refuses it. */
export const BoardEdit = JsonTaggedUnion({
  AddCard: {
    planVersion: Schema.Int,
    card: SentCardDraft,
    index: Schema.optionalKey(Index),
  },
  EditCard: {
    planVersion: Schema.Int,
    cardId: Schema.String,
    patch: SentCardPatch,
  },
  MoveCard: { planVersion: Schema.Int, cardId: Schema.String, index: Index },
  CancelCard: { planVersion: Schema.Int, cardId: Schema.String },
  /** Ends the Plan without completing it, for work that was finished elsewhere or is no longer wanted. */
  ClosePlan: { planVersion: Schema.Int },
});
export type BoardEdit = typeof BoardEdit.Type;

const StepPosition = Index.annotate({
  identifier: "StepPosition",
  description: "0-based position in the Plan's step list.",
});

/** List fields of a step/card that patch_items can append to or remove from. */
export const CardList = Schema.Literals([
  "dependsOn",
  "acceptanceCriteria",
  "ruleRefs",
  "expectedResults",
  "boundaries",
  "requiredEvidence",
]).annotate({ identifier: "CardList" });
export type CardList = typeof CardList.Type;

/** One change the model makes to the current Plan's steps; `action` picks it. */
export const PlanEdit = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("add"),
    // The model names the id so dependencies and later edits can refer to the new step.
    step: Schema.Struct(planStepFields),
    index: Schema.optionalKey(StepPosition),
  }),
  Schema.Struct({ action: Schema.Literal("edit"), stepId: Schema.String, patch: CardPatch }),
  Schema.Struct({
    action: Schema.Literal("patch_items"),
    stepId: Schema.String,
    list: CardList,
    add: Schema.optionalKey(Schema.Array(CardText)),
    remove: Schema.optionalKey(Schema.Array(CardText)),
  }),
  Schema.Struct({ action: Schema.Literal("move"), stepId: Schema.String, index: StepPosition }),
  Schema.Struct({ action: Schema.Literal("remove"), stepId: Schema.String }),
]);
export type PlanEdit = typeof PlanEdit.Type;

/** Changes to the Plan version the model read, applied in order and saved as its next version. */
export const EditPlan = Schema.Struct({
  planVersion: Schema.Int,
  summary: Schema.optionalKey(CardText),
  status: Schema.optionalKey(Schema.Literals(["draft", "ready"])),
  risks: Schema.optionalKey(Schema.Array(Schema.String)),
  openQuestions: Schema.optionalKey(Schema.Array(Schema.String)),
  edits: Schema.optionalKey(Schema.Array(PlanEdit).pipe(Schema.check(Schema.isMinLength(1)))),
});
export type EditPlan = typeof EditPlan.Type;

/** What a user asked of an executing card; the orchestrator resolves it. */
export const UserChange = JsonTaggedUnion({
  Edit: { patch: SentCardPatch },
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
  cardId: Schema.String,
  planVersion: Schema.Int,
  change: UserChange,
  status: UserChangeRequestStatus,
  reason: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type UserChangeRequest = typeof UserChangeRequest.Type;

/**
 * What a person means by dragging a card on the board. The board turns a drop into one of these;
 * the owner decides the card's status from it.
 */
export const BoardIntent = JsonTaggedUnion({
  /** Same column: the card takes the place of `at`, which ranks it in its Goal's queue. */
  Reorder: { cardId: Schema.String, at: Schema.String },
  /** A blocked card goes back on the queue with a fresh attempt record. */
  Requeue: { cardId: Schema.String },
  Hold: { cardId: Schema.String },
  Release: { cardId: Schema.String },
  /** A card the planner added, waiting for approval, may run; refusing it is `Cancel`. */
  Approve: { cardId: Schema.String },
  /** A change to an executing card, which the orchestrator resolves. */
  ChangeRequest: { cardId: Schema.String, patch: SentCardPatch },
  Cancel: { cardId: Schema.String },
  /**
   * The card leaves this Plan for another conversation's Plan of the same project, placed before
   * `at` there (or last). It keeps its contract, loses its dependencies and starts over there.
   */
  Transfer: { cardId: Schema.String, toSessionId: Schema.String, at: Schema.NullOr(Schema.String) },
});
export type BoardIntent = typeof BoardIntent.Type;

/** A card with the author of the latest revision that changed it, when one is recorded. */
export const BoardCard = Schema.Struct({
  card: PlanStep,
  lastChange: Schema.NullOr(
    Schema.Struct({ author: Schema.NullOr(BoardAuthor), at: Schema.String }),
  ),
});
export type BoardCard = typeof BoardCard.Type;

/** One saved revision that changed cards, newest first in the view. */
export const BoardRevision = Schema.Struct({
  revisionId: Schema.Int,
  at: Schema.String,
  /** Null for revisions saved before authors were recorded, or by phase and lifecycle saves. */
  author: Schema.NullOr(BoardAuthor),
  detail: Schema.String,
  cardIds: Schema.Array(Schema.String),
});
export type BoardRevision = typeof BoardRevision.Type;

/** `GET /api/sessions/:session/board`: the Plan as a board and how it got there. */
export const BoardView = Schema.Struct({
  plan: Schema.NullOr(PlanSummary),
  cards: Schema.Array(BoardCard),
  /** The current Goal's expected results, which cards name by id, each with where it stands. */
  expectedResults: Schema.Array(BoardExpectedResult),
  history: Schema.Array(BoardRevision),
  pendingChanges: Schema.Array(UserChangeRequest),
}).pipe(Schema.encodeKeys(releasedGoalKeys));
export type BoardView = typeof BoardView.Type;

/** A board change saved: the workflow state after it. */
export const BoardEditApplied = Schema.TaggedStruct("Applied", { state: WorkflowState }).pipe(
  jsonTagged,
);

/** A change to an executing card, stored as a request the orchestrator resolves. */
export const BoardEditRequested = Schema.TaggedStruct("Requested", {
  request: UserChangeRequest,
}).pipe(jsonTagged);

export const BoardEditResultCases = Schema.Union([BoardEditApplied, BoardEditRequested]);
/** Answer to a board change: the saved state, or the request stored for an executing card. */
export type BoardEditResultCases = typeof BoardEditResultCases.Type;

/** Why a board change is refused: the Plan or the card moved on. */
export const BoardEditRefusalReason = Schema.Literals([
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

const blockerFields = {
  detail: Schema.NonEmptyString,
  evidence: Schema.Array(Schema.NonEmptyString).pipe(Schema.check(Schema.isMinLength(1))),
};

/**
 * Why the server stops a continuation. The model recorded these once; a stored execution may
 * still hold any of them.
 */
export const WorkflowBlocker = Schema.Struct({
  reason: Schema.Literals([
    "user_decision",
    "permission",
    "external_dependency",
    "repeated_failure",
  ]),
  ...blockerFields,
});
export type WorkflowBlocker = typeof WorkflowBlocker.Type;

const executionFields = {
  runId: Schema.String,
  goalVersion: Schema.Int,
  planVersion: Schema.Int,
};

export const WorkflowExecutionState = JsonTaggedUnion({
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
      ...WorkflowBlocker.fields.reason.literals,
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
      "workflow_changed",
      "completed",
      "state_reconciled",
    ]),
  },
});
export type WorkflowExecutionState = typeof WorkflowExecutionState.Type;

/** A note the page shows beside the workflow state; see `Workflows.display`. */
export const WorkflowDisplay = Schema.Literal("card_reclassifying");
export type WorkflowDisplay = typeof WorkflowDisplay.Type;

export const WorkflowActionReason = Schema.Literals([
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
export type WorkflowActionReason = typeof WorkflowActionReason.Type;

export const WorkflowActionDecision = Schema.Union([
  Schema.Struct({
    allowed: Schema.Literal(true),
    intent: Schema.optionalKey(Schema.Literals(["start", "continue"])),
  }),
  Schema.Struct({ allowed: Schema.Literal(false), reason: WorkflowActionReason }),
]);
export type WorkflowActionDecision = typeof WorkflowActionDecision.Type;

/** What the page may ask of the workflow now: each move and each control, allowed or why not. */
export const WorkflowActions = Schema.Struct({
  moves: Schema.Record(WorkflowMove, WorkflowActionDecision),
  controls: Schema.Record(WorkflowAction, WorkflowActionDecision),
});
export type WorkflowActions = typeof WorkflowActions.Type;

/**
 * A wait still pending before the server runs again a run cut from outside, for the session's run
 * state: the cut run and when the run that goes on with it starts.
 */
export const ProviderRetryView = Schema.Struct({
  runId: Schema.String,
  retryAt: Schema.Finite,
});
export type ProviderRetryView = typeof ProviderRetryView.Type;
