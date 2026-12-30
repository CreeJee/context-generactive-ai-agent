import { NodeCrypto } from "@effect/platform-node";
import {
  Array as Arr,
  Chunk,
  DateTime,
  Context,
  Data,
  Effect,
  HashMap,
  HashSet,
  Iterable,
  Layer,
  Match,
  MutableHashMap,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import { optionalProperty } from "../optional-property.ts";
import { GoalActionReason } from "./actions.ts";
import {
  decodeGoalState,
  GoalEvent,
  goalTransitionStateOf,
  goalTransitions,
  reconciledPhase,
  type Standing,
  standingOf,
  progressOfGoalTasks,
} from "./goal-transitions.ts";
import { sessionProjectFinder } from "../sessions/session-project.ts";
import { currentStatesSql, revisionStateSql } from "./state-rows.ts";
import {
  BoardAuthor,
  GoalTaskStatus,
  goalTaskContract,
  GoalTaskProgressStatus,
  type GoalTaskApproval,
} from "./goal-task.ts";
import {
  GoalArtifact,
  ExpectedResults,
  OpenQuestion,
  keptGoalTaskFields,
  GoalHistoryEvent,
  PlanArtifact,
  type PlanEdit,
  type PlanEditItem,
  GoalTask,
  goalTaskFields,
  GoalTaskWork,
  verificationDefault,
  GoalAction,
  type GoalDisplay,
  type GoalPhaseMove,
  type GoalPhase,
  GoalState,
  decodedPhase,
  StoredGoalPhase,
} from "./contracts.ts";
import type { DelegationStatus } from "../agent-delegations/contracts.ts";
import { notStartedStatus, verifyPlanDependencies } from "./goal-task-dependencies.ts";
import { verifyPlanExpectedResultRefs } from "./goal-task-expected-results.ts";
import { applyGoalEdits, type EditGoal } from "./goal-edit.ts";
import {
  BoardEditPlan,
  BoardEditRefused,
  BoardEditResult,
  closedPlan,
  patchGoalTaskList,
  planBoardEdit,
  planGoalTaskApproval,
  planGoalTaskSuspension,
  planGoalTaskTransition,
  planEnded,
  UserChange,
  type BoardEdit,
  type GoalTaskApprovalChange,
  type GoalTaskTransition,
  type UserChangeRequest,
} from "./board-edit-rules.ts";
import { logFailure } from "../runtime/logged-failures.ts";
import { Wiki } from "../wiki/wiki.ts";

export {
  GoalArtifact,
  ExpectedResult,
  PlanArtifact,
  GoalTask,
  VerificationStatus,
  GoalAction,
  GoalPhaseMove,
  GoalPhase,
  GoalState,
} from "./contracts.ts";

// Plans saved before Goal boards hold pending/completed.
const PersistedGoalTask = Schema.Struct({
  ...keptGoalTaskFields,
  status: Schema.Union([GoalTaskStatus, GoalTaskProgressStatus]),
});

/** The saved Goal tasks, each with its column on the board. */
const goalTaskStatuses = (
  goalTasks: ReadonlyArray<typeof PersistedGoalTask.Type>,
): Array<GoalTask> => {
  const done = HashSet.fromIterable(
    Iterable.map(
      Iterable.filter(
        goalTasks,
        (goalTask) => goalTask.status === "done" || goalTask.status === "completed",
      ),
      (goalTask) => goalTask.id,
    ),
  );
  const notStarted = notStartedStatus(goalTasks, (id) => HashSet.has(done, id));
  return goalTasks.map((goalTask): GoalTask => ({
    ...goalTask,
    status: Match.value(goalTask.status).pipe(
      Match.withReturnType<GoalTaskStatus>(),
      Match.when("pending", () => notStarted(goalTask)),
      Match.when("completed", () => "done"),
      Match.orElse((status) => status),
    ),
  }));
};

/**
 * Whether a replan left a Goal task's work the same; which expected results it serves is not its work.
 */
const sameGoalTaskWork = Schema.toEquivalence(GoalTaskWork);
/**
 * A Goal task's progress through a replan. A started Goal task whose work the replan leaves unchanged keeps
 * it; any other Goal task starts over, and a Goal task not started is placed again by its dependencies.
 */
const replannedProgress = (
  prior: GoalTask,
  goalTask: WritePlan["goalTasks"][number],
): Pick<typeof PersistedGoalTask.Type, "status" | "evidence"> =>
  sameGoalTaskWork(prior, goalTask) && prior.status !== "backlog" && prior.status !== "ready"
    ? { status: prior.status, evidence: prior.evidence }
    : { status: "pending", evidence: [] };

/** Translate one item of edit_plan to the command checked against the current Plan version. */
const boardCommandOf = (
  edit: PlanEditItem,
  planVersion: number,
  plan: PlanArtifact | null,
): { readonly edit: BoardEdit; readonly newGoalTaskId: string } =>
  Match.value(edit).pipe(
    Match.discriminatorsExhaustive("action")({
      add: ({ goalTask: { id, ...goalTask }, index }) => ({
        edit: {
          _tag: "AddGoalTask" as const,
          planVersion,
          goalTask,
          ...optionalProperty("index", index),
        },
        newGoalTaskId: id,
      }),
      edit: ({ goalTaskId, patch }) => ({
        edit: { _tag: "EditGoalTask" as const, planVersion, goalTaskId, patch },
        newGoalTaskId: "",
      }),
      patch_items: ({ goalTaskId, list, add, remove }) => {
        const goalTask = plan?.goalTasks.find((goalTask) => goalTask.id === goalTaskId);
        const patch =
          goalTask === undefined
            ? {}
            : patchGoalTaskList(goalTask, list, {
                ...optionalProperty("add", add),
                ...optionalProperty("remove", remove),
              });
        return {
          edit: { _tag: "EditGoalTask" as const, planVersion, goalTaskId, patch },
          newGoalTaskId: "",
        };
      },
      move: ({ goalTaskId, index }) => ({
        edit: { _tag: "MoveGoalTask" as const, planVersion, goalTaskId, index },
        newGoalTaskId: "",
      }),
      remove: ({ goalTaskId }) => ({
        edit: { _tag: "CancelGoalTask" as const, planVersion, goalTaskId },
        newGoalTaskId: "",
      }),
    }),
  );

export const WriteGoal = Schema.Struct({
  statement: Schema.String,
  expectedResults: ExpectedResults,
  constraints: Schema.Array(Schema.String),
  nonGoals: Schema.Array(Schema.String),
  assumptions: Schema.Array(Schema.String),
  openQuestions: Schema.Array(OpenQuestion),
  status: Schema.Literals(["draft", "active"]),
});
export type WriteGoal = typeof WriteGoal.Type;

/** A separate independent success criterion, never read out of an ordinary Goal edit. */
export const StartNewGoal = Schema.Struct({
  action: Schema.Literal("new_independent_goal"),
  previousGoalInstanceId: Schema.NullOr(Schema.String),
  reason: Schema.String,
  goal: WriteGoal,
});
export type StartNewGoal = typeof StartNewGoal.Type;

export class NewGoalTransitionRefused extends Schema.TaggedError<
  NewGoalTransitionRefused,
  { readonly brand: unique symbol }
>()("NewGoalTransitionRefused", {
  reason: Schema.Literals([
    "disabled",
    "phase_not_authorized",
    "goal_missing",
    "goal_state_changed",
    "run_end_uncertain",
    "transition_pending",
    "run_active",
    "execution_outstanding",
  ]),
  /** The session's tasks that are not finished yet, when they are why the request is refused. */
  delegationIds: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The session's other runs still running or waiting on an approval, when they hold it back. */
  runIds: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

/**
 * A refusal a resolved new Goal request holds: every current reason, and `owner_effect_uncertain`,
 * which earlier versions stored and nothing makes any more.
 */
const StoredNewGoalRefusal = Schema.Literals([
  ...NewGoalTransitionRefused.fields.reason.literals,
  "owner_effect_uncertain",
]);

/**
 * Task statuses that still hold a new Goal back: the task runs, waits, or can still be resumed.
 * A failed or cancelled task has ended, so it no longer does.
 */
const unfinishedDelegationStatuses: ReadonlyArray<DelegationStatus> = [
  "queued",
  "running",
  "waiting",
  "blocked",
  "interrupted",
  "resumable",
  "resuming",
];

/** Where a run's queued new Goal stands once the owner resolves it; `none` when it queued none. */
export type NewGoalResolution = Data.TaggedEnum<{
  none: {};
  accepted: {};
  applied: { readonly goalInstanceId: string | null };
  rejected: { readonly reason: typeof StoredNewGoalRefusal.Type | null };
}>;
export const NewGoalResolution = Data.taggedEnum<NewGoalResolution>();

export const WritePlan = Schema.Struct({
  summary: Schema.String,
  goalTasks: Schema.Array(Schema.Struct(goalTaskFields)),
  risks: Schema.Array(Schema.String),
  openQuestions: Schema.Array(Schema.String),
  status: Schema.Literals(["draft", "ready"]),
});
export type WritePlan = typeof WritePlan.Type;

const emptyState = (): GoalState => ({
  phase: "chat",
  goal: null,
  plan: null,
  history: [],
  stageOnly: false,
});

// A saved Plan's Goal tasks may still hold the statuses written before Goal boards.
const PersistedPlanArtifact = Schema.Struct({
  ...PlanArtifact.fields,
  goalTasks: Schema.Array(PersistedGoalTask),
});
const PersistedGoalState = Schema.Struct({
  phase: StoredGoalPhase,
  goal: Schema.NullOr(GoalArtifact),
  plan: Schema.NullOr(PersistedPlanArtifact),
  history: Schema.Array(GoalHistoryEvent),
  stageOnly: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(false))),
});
const persistedPlan = (plan: typeof PersistedPlanArtifact.Type | null): GoalState["plan"] =>
  plan === null ? null : { ...plan, goalTasks: goalTaskStatuses(plan.goalTasks) };
const decodeStoredGoalState = (json: string) =>
  Schema.decodeEffect(Schema.fromJsonString(PersistedGoalState))(json).pipe(
    Effect.map((stored): GoalState => ({
      phase: decodedPhase(stored.phase),
      goal: stored.goal,
      plan: persistedPlan(stored.plan),
      history: stored.history,
      stageOnly: stored.stageOnly,
    })),
  );
const decodePersistedPlan = Schema.decodeEffect(Schema.fromJsonString(PersistedPlanArtifact));
/** The Plan a revision keeps in `plan_json`; NULL when the revision has none. */
export const decodeRevisionPlan = (json: string | null) =>
  json === null ? Effect.succeed(null) : Effect.map(decodePersistedPlan(json), persistedPlan);
const encodeGoalTask = Schema.encodeEffect(Schema.fromJsonString(GoalTask));
/** Each Goal task of a revision's stored Plan in its encoded form, by id, in Plan order. */
export const revisionGoalTasks = (json: string | null) =>
  Effect.flatMap(decodeRevisionPlan(json), (plan) =>
    Effect.map(
      Effect.forEach(
        plan?.goalTasks ?? [],
        (goalTask) =>
          Effect.map(encodeGoalTask(goalTask), (encoded) => [goalTask.id, encoded] as const),
        { concurrency: 1 },
      ),
      // The mutable map keeps Plan order, which `boardChange` reports the Goal tasks in.
      (entries): MutableHashMap.MutableHashMap<string, string> =>
        MutableHashMap.fromIterable(entries),
    ),
  );
const encodeGoalTaskIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
/** A Goal task's notes for its next agent run, as `goal_tasks.notes_json` stores them. */
const encodeNotes = encodeGoalTaskIds;
/**
 * The Goal tasks a revision changed from the revision before it in its session, encoded for
 * `goal_board_changes`: the added and changed ones in Plan order, then the removed ones. None
 * when it changed no Goal task.
 */
export const boardChange = ({
  before,
  after,
}: {
  readonly before: MutableHashMap.MutableHashMap<string, string>;
  readonly after: MutableHashMap.MutableHashMap<string, string>;
}): Effect.Effect<Option.Option<string>, Schema.SchemaError> =>
  Arr.match(
    Arr.filterMap(after, ([id, json]) =>
      Option.contains(MutableHashMap.get(before, id), json) ? Result.failVoid : Result.succeed(id),
    ).concat(Arr.filter(MutableHashMap.keys(before), (id) => !MutableHashMap.has(after, id))),
    {
      onEmpty: () => Effect.succeedNone,
      onNonEmpty: (ids) => Effect.asSome(encodeGoalTaskIds(ids)),
    },
  );
const encodeGoal = Schema.encodeEffect(Schema.fromJsonString(GoalArtifact));
const encodePlan = Schema.encodeEffect(Schema.fromJsonString(PlanArtifact));
const encodeAuthor = Schema.encodeEffect(Schema.fromJsonString(BoardAuthor));
const encodeChange = Schema.encodeEffect(Schema.fromJsonString(UserChange));

/** The Goal state store could not be read or written; the cause stays with the error. */
export class GoalStateStorageError extends Schema.TaggedError<
  GoalStateStorageError,
  { readonly brand: unique symbol }
>()("GoalStateStorageError", { cause: Schema.Defect() }) {}
const mapStoreFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    effect,
    (error: E): error is Extract<E, SqlError.SqlError | Schema.SchemaError> =>
      Predicate.isTagged(error, "SqlError") || Predicate.isTagged(error, "SchemaError"),
    (cause) => Effect.fail(GoalStateStorageError.make({ cause })),
  );
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(StartNewGoal));
const decodeRequest = Schema.decodeEffect(Schema.fromJsonString(StartNewGoal));

export class GoalTransitionRefused extends Schema.TaggedError<
  GoalTransitionRefused,
  { readonly brand: unique symbol }
>()("GoalTransitionRefused", { reason: GoalActionReason }) {}

/** `state` with the phase and statuses `standing` decided; a changed artifact is stamped `at`. */
const withStanding = (state: GoalState, standing: Standing, at: string): GoalState => ({
  ...state,
  phase: standing.phase,
  goal:
    state.goal === null || standing.goal === null || standing.goal.status === state.goal.status
      ? state.goal
      : { ...state.goal, status: standing.goal.status, updatedAt: at },
  plan:
    state.plan === null || standing.plan === null || standing.plan.status === state.plan.status
      ? state.plan
      : { ...state.plan, status: standing.plan.status, updatedAt: at },
});
const unchanged = (next: GoalState, current: GoalState) =>
  next.phase === current.phase && next.goal === current.goal && next.plan === current.plan;

const make = (options: { readonly allowNewGoal?: boolean } = {}) =>
  Effect.gen(function* () {
    const crypto = yield* SecureRandom.SecureRandom;
    const sql = yield* SqlClient.SqlClient;
    const wiki = yield* Wiki;
    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    /**
     * One session's read-modify-write commits or rolls back as a whole. The transaction holds the
     * one connection, so it already runs alone; a key lock around it would deadlock a caller that
     * opened the transaction first.
     */
    const transacted = <A, E>(effect: Effect.Effect<A, E>) =>
      mapStoreFailure(sql.withTransaction(effect));
    const stateJson = sql.literal(revisionStateSql("r"));
    const currentStates = sql.literal(currentStatesSql);
    const selectState = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ state_json: Schema.String }),
      execute: (sessionId) =>
        sql`SELECT json_set(${stateJson}, '$.stageOnly',
            json(CASE WHEN w.stage_only = 1 THEN 'true' ELSE 'false' END)) AS state_json
          FROM ${currentStates} WHERE w.session_id = ${sessionId}`,
    });
    const selectPhase = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ phase: Schema.String }),
      execute: (sessionId) =>
        sql`SELECT r.phase FROM ${currentStates} WHERE w.session_id = ${sessionId}`,
    });
    const lastHistoryEvent = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ sequence: Schema.Finite }),
      execute: (sessionId) => sql`SELECT sequence FROM goal_history_events
        WHERE session_id = ${sessionId} ORDER BY sequence DESC LIMIT 1`,
    });
    const latestPlan = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ plan_json: Schema.NullOr(Schema.String) }),
      execute: (sessionId) => sql`SELECT plan_json FROM goal_state_revisions
        WHERE session_id = ${sessionId} ORDER BY id DESC LIMIT 1`,
    });
    const goalIdentity = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ goal_instance_id: Schema.String }),
      execute: (sessionId) =>
        sql`SELECT goal_instance_id FROM goal_identities WHERE session_id = ${sessionId}`,
    });
    /** A closed Plan ends its Goal's wiki Overlay; Base stays. */
    const discardGoalOverlay = (sessionId: string) =>
      Effect.flatMap(goalIdentity(sessionId), (identity) =>
        Option.isSome(identity)
          ? wiki.discardOverlay(identity.value.goal_instance_id)
          : Effect.void,
      );
    const projectOf = sessionProjectFinder(sql);
    /**
     * Locks the Goal's spec as its Plan starts running. No Overlay, or one no longer active, leaves
     * the run as it was; an empty or impure spec refuses the run.
     */
    const approveGoalOverlay = Effect.fnUntraced(function* (
      sessionId: string,
      approval?: import("./contracts.ts").GoalApproval | null,
    ) {
      const identity = yield* goalIdentity(sessionId);
      const projectId = yield* projectOf(sessionId);
      if (
        approval !== undefined &&
        (approval === null ||
          Option.isNone(identity) ||
          Option.isNone(projectId) ||
          approval.goalInstanceId !== identity.value.goal_instance_id ||
          approval.specVersion !==
            (yield* wiki.specVersion(projectId.value, identity.value.goal_instance_id)))
      )
        return yield* GoalTransitionRefused.make({ reason: "plan_outdated" });
      if (Option.isNone(identity) || Option.isNone(projectId)) return;
      yield* wiki.approveOverlay(projectId.value, identity.value.goal_instance_id).pipe(
        Effect.asVoid,
        Effect.catchTags({
          OverlayNotFound: () => Effect.void,
          OverlayNotActive: () => Effect.void,
          OverlayEmpty: () => Effect.fail(GoalTransitionRefused.make({ reason: "spec_empty" })),
          DomainLayerImpure: () =>
            Effect.fail(GoalTransitionRefused.make({ reason: "spec_impure" })),
        }),
      );
    });
    const latestRevision = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ id: Schema.Finite }),
      execute: (sessionId) => sql`SELECT id FROM goal_state_revisions
        WHERE session_id = ${sessionId} ORDER BY id DESC LIMIT 1`,
    });
    const runOf = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ thread_id: Schema.String, status: Schema.String }),
      execute: (runId) => sql`SELECT thread_id, status FROM chat_runs WHERE run_id = ${runId}`,
    });
    const bindingOf = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({
        session_id: Schema.String,
        goal_instance_id: Schema.String,
        goal_state_revision_id: Schema.Finite,
      }),
      execute: (runId) => sql`SELECT session_id, goal_instance_id, goal_state_revision_id
        FROM goal_run_bindings WHERE run_id = ${runId}`,
    });
    const requestOf = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ payload_json: Schema.String, status: Schema.String }),
      execute: (runId) =>
        sql`SELECT payload_json, status FROM new_goal_requests WHERE run_id = ${runId}`,
    });
    const requestRowOf = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({
        session_id: Schema.String,
        payload_json: Schema.String,
        source_revision_id: Schema.Finite,
        status: Schema.Literals(["accepted", "applied", "rejected"]),
        reason: Schema.NullOr(StoredNewGoalRefusal),
        applied_goal_instance_id: Schema.NullOr(Schema.String),
      }),
      execute: (runId) => sql`SELECT session_id, payload_json, source_revision_id, status, reason,
        applied_goal_instance_id FROM new_goal_requests WHERE run_id = ${runId}`,
    });
    const exists = <Row>(statement: Effect.Effect<ReadonlyArray<Row>, SqlError.SqlError>) =>
      Effect.map(statement, (rows) => rows.length > 0);
    const pendingNewGoal = (sessionId: string) =>
      exists(sql`SELECT run_id FROM new_goal_requests
        WHERE session_id = ${sessionId} AND status = 'accepted' LIMIT 1`);
    const insertGoalIdentity = (sessionId: string, goalInstanceId: string, now: string) =>
      sql`INSERT INTO goal_identities (session_id, goal_instance_id, created_at)
        VALUES (${sessionId}, ${goalInstanceId}, ${now})`;

    const get = (sessionId: string) =>
      selectState(sessionId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed(emptyState()),
            onSome: (row) => decodeStoredGoalState(row.state_json),
          }),
        ),
      );
    /** Board changes name their author; phase, Goal and lifecycle saves record none. */
    const save = Effect.fnUntraced(function* (
      sessionId: string,
      state: GoalState,
      author?: BoardAuthor,
    ) {
      const now = yield* nowIso;
      // Going back from running to planning unlocks the Goal's spec for edits.
      const storedPhase = yield* selectPhase(sessionId);
      if (
        state.phase === "planning" &&
        Option.exists(storedPhase, (stored) => stored.phase === "running")
      ) {
        const identity = yield* goalIdentity(sessionId);
        if (Option.isSome(identity)) yield* wiki.reopenOverlay(identity.value.goal_instance_id);
      }
      const goalJson = state.goal === null ? null : yield* encodeGoal(state.goal);
      const planJson = state.plan === null ? null : yield* encodePlan(state.plan);
      const authorJson = author === undefined ? null : yield* encodeAuthor(author);
      // The board's history: the Goal tasks this revision changes from the session's latest one.
      const change = yield* boardChange({
        before: yield* revisionGoalTasks(
          Option.match(yield* latestPlan(sessionId), {
            onNone: () => null,
            onSome: (row) => row.plan_json,
          }),
        ),
        after: yield* revisionGoalTasks(planJson),
      });
      // The history only grows: the events past the stored ones are this change's.
      const stored = Option.match(yield* lastHistoryEvent(sessionId), {
        onNone: () => 0,
        onSome: ({ sequence }) => sequence,
      });
      yield* Arr.match(
        state.history.filter((event) => event.sequence > stored),
        {
          onEmpty: () => Effect.void,
          onNonEmpty: (added) =>
            sql`INSERT INTO goal_history_events ${sql.insert(
              Arr.map(added, ({ sequence, at, kind, detail }) => ({
                session_id: sessionId,
                sequence,
                at,
                kind,
                detail,
              })),
            )}`,
        },
      );
      yield* sql`INSERT INTO goal_state_revisions
        (session_id, phase, goal_json, plan_json, history_length, goal_version, plan_version,
         provenance, created_at, goal_instance_id, author_json)
        VALUES (${sessionId}, ${state.phase}, ${goalJson}, ${planJson},
          ${state.history.length},
          ${state.goal?.version ?? null}, ${state.plan?.version ?? null}, 'recorded', ${now},
          (SELECT goal_instance_id FROM goal_identities WHERE session_id = ${sessionId}),
          ${authorJson})`;
      // The revision just inserted on this connection.
      // stageOnly lives only on the session row and only while the Goal is being planned.
      const stageOnly = state.phase === "planning" && state.stageOnly ? 1 : 0;
      yield* sql`INSERT INTO session_goal_states (session_id, revision_id, updated_at, stage_only)
        VALUES (${sessionId}, last_insert_rowid(), ${now}, ${stageOnly})
        ON CONFLICT(session_id) DO UPDATE SET revision_id = excluded.revision_id,
          updated_at = excluded.updated_at, stage_only = excluded.stage_only`;
      yield* Option.match(change, {
        onNone: () => Effect.void,
        onSome: (json) => sql`INSERT INTO goal_board_changes
          (revision_id, session_id, goal_task_ids_json)
          SELECT revision_id, session_id, ${json} FROM session_goal_states
          WHERE session_id = ${sessionId}`,
      });
      return state;
    });
    const change = <E>(
      sessionId: string,
      update: (current: GoalState) => Effect.Effect<GoalState, E>,
      author?: BoardAuthor,
    ) =>
      transacted(
        Effect.gen(function* () {
          const current = yield* get(sessionId);
          const next = yield* update(current);
          return next === current ? current : yield* save(sessionId, next, author);
        }),
      );
    /** Whether the session's current Goal runs as an active Goal board. */
    const isBoardRunning = (sessionId: string) =>
      exists(sql`SELECT 1 AS active FROM goal_boards k JOIN goal_identities g
        ON g.goal_instance_id = k.goal_instance_id
        WHERE g.session_id = ${sessionId} AND k.status = 'active'`);
    /**
     * A Goal task id a Plan brings back, or whose work it replaces, names a new Goal task: the earlier
     * Goal task's failure streak, replans, pending reason and notes stay behind. Its agent starts a new
     * conversation on the earlier Goal task's branch, as a Goal task reassigned after a change does, and is
     * told the work there was done for the earlier Goal task.
     */
    const renewReplacedGoalTasks = (
      sessionId: string,
      before: readonly GoalTask[],
      after: WritePlan["goalTasks"],
    ) => {
      const previous = HashMap.fromIterable(
        Iterable.map(before, (goalTask) => [goalTask.id, goalTask]),
      );
      const replaced = after.flatMap((goalTask) =>
        Option.exists(HashMap.get(previous, goalTask.id), (prior) =>
          sameGoalTaskWork(prior, goalTask),
        )
          ? []
          : [goalTask.id],
      );
      return Arr.match(replaced, {
        onEmpty: () => Effect.void,
        onNonEmpty: (ids) =>
          Effect.flatMap(
            encodeNotes([
              "The planner rewrote this Goal task. Changes already in your folder were made for its earlier version: keep only what this version needs.",
            ]),
            (notes) => sql`UPDATE goal_tasks SET failure_streak = 0, replans = 0,
                not_before = NULL, reason = NULL, notes_json = ${notes},
generation = generation + 1
              WHERE goal_instance_id =
  (SELECT goal_instance_id FROM goal_identities
   WHERE session_id = ${sessionId})
                AND goal_task_id IN ${sql.in(ids)}`,
          ),
      });
    };
    /**
     * The approval a Goal task the planner adds now waits for: on a board running an approved Plan,
     * every new Goal task it adds waits until the board's approval policy approves it. A Goal task written
     * while planning is approved with the Plan, even when an earlier approval left its board
     * active. A user's own Goal tasks never wait.
     */
    const approvalFor = (
      sessionId: string,
      current: GoalState,
      author: BoardAuthor | undefined,
      at: string,
    ) =>
      author === undefined || BoardAuthor.guards.User(author) || current.phase !== "running"
        ? Effect.succeedNone
        : Effect.map(isBoardRunning(sessionId), (boardRunning) =>
            boardRunning
              ? Option.some<GoalTaskApproval>({ requestedBy: author, at })
              : Option.none(),
          );
    const event = (
      state: GoalState,
      kind: (typeof GoalHistoryEvent.Type)["kind"],
      detail: string,
      at: string,
    ) => ({
      sequence: (state.history.at(-1)?.sequence ?? 0) + 1,
      at,
      kind,
      detail,
    });
    /** The state after a Plan ends without completion; the transition decided its `phase`. */
    const closing = (
      current: GoalState,
      plan: PlanArtifact,
      detail: string,
      at: string,
      phase: GoalPhase,
    ): GoalState => {
      const closed: GoalState = {
        ...current,
        phase,
        plan: { ...plan, updatedAt: at },
        history: [...current.history, event(current, "plan_closed", detail, at)],
      };
      return phase === current.phase
        ? closed
        : {
            ...closed,
            history: [
              ...closed.history,
              event(closed, "phase_changed", `${current.phase} -> ${phase} (plan closed)`, at),
            ],
          };
    };
    /** The state of `current`, a conflict 0.0.17 left repaired in memory. */
    const transitionState = (current: GoalState) => goalTransitionStateOf(standingOf(current));
    /**
     * `current` with a conflict repaired and a stale progress position corrected; `boardRunning` when the
     * session's Goal runs as an active board.
     */
    const reconciledState = (current: GoalState, now: string, boardRunning: boolean) => {
      const repaired = transitionState(current).standing;
      return withStanding(
        current,
        { ...repaired, phase: reconciledPhase({ ...repaired, boardRunning }) },
        now,
      );
    };
    /** `current` reconciled, saved if changed. */
    const reconciled = Effect.fnUntraced(function* (
      sessionId: string,
      current: GoalState,
      boardRunning: boolean,
    ) {
      const now = yield* nowIso;
      const next = reconciledState(current, now, boardRunning);
      if (unchanged(next, current)) return current;
      return yield* save(sessionId, {
        ...next,
        history: [
          ...next.history,
          event(
            current,
            "phase_changed",
            `${current.phase} -> ${next.phase} (state reconciled)`,
            now,
          ),
        ],
      });
    });
    const refuseNewGoal = (reason: NewGoalTransitionRefused["reason"]) =>
      Effect.fail(NewGoalTransitionRefused.make({ reason }));
    // Used both at tool admission and again at the completed-run owner boundary.
    // Only admission may exclude its own (still running) run; application excludes none.
    const checkNewGoal = Effect.fnUntraced(function* (
      sessionId: string,
      input: StartNewGoal,
      request: Extract<GoalEvent, { readonly _tag: "NewGoalRequested" | "NewGoalStarted" }>,
      callingRunId?: string,
    ) {
      if (options.allowNewGoal === false) return yield* refuseNewGoal("disabled");
      const current = yield* get(sessionId);
      const state = transitionState(current);
      const source = Match.valueTags(request, {
        NewGoalRequested: (requested) => goalTransitions.NewGoalRequested(state, requested),
        NewGoalStarted: (started) => goalTransitions.NewGoalStarted(state, started),
      });
      if (source._tag === "Refused") return yield* refuseNewGoal(source.reason);
      const identity = yield* goalIdentity(sessionId);
      if (
        Option.getOrNull(Option.map(identity, (row) => row.goal_instance_id)) !==
        input.previousGoalInstanceId
      )
        return yield* refuseNewGoal("goal_state_changed");
      // The refusal names the runs, so the model can tell the user what holds the new Goal back.
      const activeRuns = yield* sql<{ readonly run_id: string }>`
        SELECT r.run_id FROM chat_runs r
        WHERE r.thread_id = ${sessionId} AND r.run_id <> ${callingRunId ?? ""}
          AND (r.status = 'running' OR r.status = 'interrupted' AND EXISTS (
            SELECT 1 FROM chat_interrupts i WHERE i.run_id = r.run_id AND i.status = 'pending'))
        ORDER BY 1 LIMIT 10`;
      if (activeRuns.length > 0)
        return yield* NewGoalTransitionRefused.make({
          reason: "run_active",
          runIds: activeRuns.map(({ run_id }) => run_id),
        });
      const unfinished = yield* sql<{ readonly id: string }>`SELECT id FROM agent_delegations
        WHERE origin_session_id = ${sessionId} AND status IN ${sql.in(unfinishedDelegationStatuses)}
        ORDER BY created_at LIMIT 10`;
      if (unfinished.length > 0)
        return yield* NewGoalTransitionRefused.make({
          reason: "execution_outstanding",
          delegationIds: unfinished.map(({ id }) => id),
        });
      return { current, identity, standing: source.standing };
    });
    const commitNewGoal = Effect.fnUntraced(function* (sessionId: string, input: StartNewGoal) {
      const { current, identity, standing } = yield* checkNewGoal(
        sessionId,
        input,
        GoalEvent.NewGoalStarted({ status: input.goal.status }),
      );
      const now = yield* nowIso;
      const newId = yield* crypto.uuidV4();
      // An unbound legacy Goal never receives a fabricated historical identity.
      yield* Option.isSome(identity)
        ? Effect.andThen(
            sql`INSERT INTO goal_instances VALUES (${newId}, ${sessionId}, ${now})`,
            sql`UPDATE goal_identities SET goal_instance_id = ${newId}, created_at = ${now}
              WHERE session_id = ${sessionId}`,
          )
        : insertGoalIdentity(sessionId, newId, now);
      // The replaced Goal's wiki changes end with it; Base stays.
      if (Option.isSome(identity)) yield* wiki.discardOverlay(identity.value.goal_instance_id);
      yield* save(sessionId, {
        phase: standing.phase,
        goal: {
          ...input.goal,
          version: 1,
          evidence: [],
          verification: verificationDefault,
          updatedAt: now,
        },
        plan: null,
        stageOnly: current.stageOnly,
        history: [
          ...current.history,
          event(
            current,
            "goal_updated",
            `explicit new Goal ${newId}; prior ${input.previousGoalInstanceId ?? "legacy/unbound"}; ${input.reason}`,
            now,
          ),
        ],
      });
      return newId;
    });
    /**
     * Resolves a run's new Goal request; doing it again changes nothing. A run `waiting` may still finish, so
     * its request stays accepted; a failed or missing run can never apply its intent.
     */
    const completeRequest = (
      sessionId: string,
      runId: string,
      waiting: (run: { readonly status: string }) => boolean,
    ) =>
      transacted(
        Effect.gen(function* () {
          const found = yield* requestRowOf(runId);
          if (Option.isNone(found) || found.value.session_id !== sessionId)
            return NewGoalResolution.none();
          const row = found.value;
          if (row.status === "applied")
            return NewGoalResolution.applied({ goalInstanceId: row.applied_goal_instance_id });
          if (row.status === "rejected") return NewGoalResolution.rejected({ reason: row.reason });
          const run = Option.getOrUndefined(yield* runOf(runId));
          if (run?.thread_id === sessionId && waiting(run)) return NewGoalResolution.accepted();
          const reject = (reason: NewGoalTransitionRefused["reason"]) =>
            nowIso.pipe(
              Effect.flatMap(
                (now) => sql`UPDATE new_goal_requests SET status = 'rejected', reason = ${reason},
              resolved_at = ${now} WHERE run_id = ${runId} AND status = 'accepted'`,
              ),
              Effect.as(NewGoalResolution.rejected({ reason })),
            );
          if (run?.thread_id !== sessionId || run.status !== "completed")
            return yield* reject("run_end_uncertain");
          const latest = yield* latestRevision(sessionId);
          if (Option.getOrUndefined(latest)?.id !== row.source_revision_id)
            return yield* reject("goal_state_changed");
          const input = yield* decodeRequest(row.payload_json);
          return yield* commitNewGoal(sessionId, input).pipe(
            Effect.flatMap((newId) =>
              nowIso.pipe(
                Effect.flatMap(
                  (now) => sql`UPDATE new_goal_requests
                SET status = 'applied', applied_goal_instance_id = ${newId}, resolved_at = ${now}
                WHERE run_id = ${runId} AND status = 'accepted'`,
                ),
                Effect.as(NewGoalResolution.applied({ goalInstanceId: newId })),
              ),
            ),
            Effect.catchTag("NewGoalTransitionRefused", (error) => reject(error.reason)),
          );
        }),
      );
    const storedStates = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ session_id: Schema.String, state_json: Schema.String }),
      execute: () => sql`SELECT w.session_id, ${stateJson} AS state_json FROM ${currentStates}
        ORDER BY w.session_id`,
    });
    const acceptedRequests = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ session_id: Schema.String, run_id: Schema.String }),
      execute: () => sql`SELECT session_id, run_id FROM new_goal_requests
        WHERE status = 'accepted' ORDER BY run_id`,
    });

    /** The standing after a board change to `plan`; `closes` when it ends the Plan. */
    const boardEdited = (current: GoalState, plan: PlanArtifact, closes: boolean) => {
      const transition = goalTransitions.BoardEdited(
        transitionState(current),
        GoalEvent.BoardEdited({ closes, ...progressOfGoalTasks(plan.goalTasks) }),
      );
      return transition._tag === "Refused"
        ? Effect.fail(BoardEditRefused.make({ reason: transition.reason }))
        : Effect.succeed(transition.standing);
    };
    /** `current` with a board change to its Goal tasks, recorded in the history. */
    const boardChanged = (
      current: GoalState,
      planned: { readonly plan: PlanArtifact; readonly detail: string },
      at: string,
    ) =>
      Effect.map(boardEdited(current, planned.plan, false), (standing) =>
        withStanding(
          {
            ...current,
            plan: { ...planned.plan, updatedAt: at },
            history: [...current.history, event(current, "board_updated", planned.detail, at)],
          },
          standing,
          at,
        ),
      );

    const goalAtVersion = SqlSchema.findOneOption({
      Request: Schema.Struct({ sessionId: Schema.String, version: Schema.Int }),
      Result: Schema.Struct({ goal_json: Schema.fromJsonString(GoalArtifact) }),
      execute: ({ sessionId, version }) => sql`SELECT goal_json FROM goal_state_revisions
        WHERE session_id = ${sessionId} AND goal_version = ${version}
          AND goal_instance_id = (SELECT goal_instance_id FROM goal_identities
            WHERE session_id = ${sessionId})
        ORDER BY id DESC LIMIT 1`,
    });

    /** The next Goal version `input` makes of the current state, with the phase it moves to. */
    const reviseGoal = (sessionId: string, current: GoalState, input: WriteGoal) =>
      Effect.gen(function* () {
        const now = yield* nowIso;
        // Only the first Goal in a new session is unambiguously new. A legacy Goal
        // without a recorded identity stays unbound; guessing it from text is unsafe.
        yield* Effect.when(
          Effect.flatMap(crypto.uuidV4(), (goalInstanceId) =>
            insertGoalIdentity(sessionId, goalInstanceId, now),
          ),
          Effect.succeed(current.goal === null),
        );
        const goal: GoalArtifact = {
          ...input,
          evidence: [],
          verification: verificationDefault,
          version: (current.goal?.version ?? 0) + 1,
          updatedAt: now,
        };
        // A Goal board keeps executing: its planner classifies each Goal task against the new
        // Goal instead.
        const { standing } = goalTransitions.GoalEdited(
          transitionState(current),
          GoalEvent.GoalEdited({
            status: input.status,
            boardRunning: yield* isBoardRunning(sessionId),
          }),
        );
        const revised = withStanding(
          {
            ...current,
            goal,
            history: [
              ...current.history,
              event(current, "goal_updated", `goal v${goal.version} (${goal.status})`, now),
            ],
          },
          standing,
          now,
        );
        return revised.phase === current.phase
          ? revised
          : {
              ...revised,
              history: [
                ...revised.history,
                event(
                  revised,
                  "phase_changed",
                  `${current.phase} -> ${revised.phase} (goal revised)`,
                  now,
                ),
              ],
            };
      });

    return {
      get: (sessionId: string) => mapStoreFailure(get(sessionId)),
      /** The session's current Goal as it stood at `version`; none when no revision holds it. */
      goalAt: (sessionId: string, version: number) =>
        mapStoreFailure(
          Effect.map(
            goalAtVersion({ sessionId, version }),
            Option.map((row) => row.goal_json),
          ),
        ),
      goalInstanceId: (sessionId: string) =>
        mapStoreFailure(
          goalIdentity(sessionId).pipe(
            Effect.map((row) =>
              Option.getOrNull(Option.map(row, (found) => found.goal_instance_id)),
            ),
          ),
        ),

      /** Repairs stale persisted phases before a new run or an idle status response. */
      reconcile: (sessionId: string) =>
        // A state that needs no repair is only read. The write transaction, which waits for any
        // other writer while it holds the engine's one connection, is for a repair alone. An active
        // board only keeps a running phase, so a state unchanged without one needs no board read.
        Effect.flatMap(mapStoreFailure(get(sessionId)), (current) =>
          Effect.flatMap(nowIso, (now) =>
            unchanged(reconciledState(current, now, false), current)
              ? Effect.succeed(current)
              : transacted(
                  Effect.flatMap(get(sessionId), (fresh) =>
                    Effect.flatMap(isBoardRunning(sessionId), (boardRunning) =>
                      reconciled(sessionId, fresh, boardRunning),
                    ),
                  ),
                ),
          ),
        ),

      /**
       * What the page says beside `state` that the state alone does not show: a Goal edit
       * keeps the phase while the planner sorts the Goal tasks again for the new Goal version.
       */
      display: (
        sessionId: string,
        state: GoalState,
      ): Effect.Effect<GoalDisplay | null, GoalStateStorageError> =>
        goalTransitionStateOf(standingOf(state))._tag === "GoalChanged"
          ? Effect.map(mapStoreFailure(isBoardRunning(sessionId)), (boardRunning) =>
              boardRunning ? "goal_task_reclassifying" : null,
            )
          : Effect.succeed(null),

      /**
       * Repairs every session whose stored Goal and Plan no transition makes, and returns their ids.
       * An active Goal board's orchestration still uses its Plan, so its session is only logged.
       */
      checkAll: mapStoreFailure(storedStates()).pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows,
            ({ session_id: sessionId, state_json: json }) =>
              decodeStoredGoalState(json).pipe(
                Effect.flatMap((current) =>
                  Result.isSuccess(decodeGoalState(standingOf(current)))
                    ? Effect.succeed([])
                    : Effect.flatMap(mapStoreFailure(isBoardRunning(sessionId)), (boardRunning) =>
                        boardRunning
                          ? Effect.as(
                              Effect.logWarning("Goal left in a conflicting state", {
                                sessionId,
                              }),
                              [],
                            )
                          : get(sessionId).pipe(
                              Effect.flatMap((stored) => reconciled(sessionId, stored, false)),
                              transacted,
                              Effect.as([sessionId]),
                            ),
                      ),
                ),
                Effect.catch((error) =>
                  Effect.as(
                    logFailure("Goal state unreadable at startup", { sessionId })(error),
                    [],
                  ),
                ),
              ),
            { concurrency: 1 },
          ),
        ),
        Effect.map((repaired) => repaired.flat()),
      ),

      /**
       * Works in plain chat or shapes the Goal as the user chose, or runs the approved Plan (`run`).
       * `stageOnly` given with `goal` sets the review stop; absent keeps it; `run` and `chat` clear it.
       */
      move: (
        sessionId: string,
        move: GoalPhaseMove,
        stageOnly?: boolean,
        approval?: import("./contracts.ts").GoalApproval | null,
      ) =>
        transacted(
          Effect.gen(function* () {
            const current = yield* get(sessionId);
            const state = transitionState(current);
            const transition =
              move === "run"
                ? goalTransitions.ExecutionApproved(state, GoalEvent.ExecutionApproved())
                : goalTransitions.Navigated(state, GoalEvent.Navigated({ to: move }));
            if (transition._tag === "Refused")
              return yield* GoalTransitionRefused.make({ reason: transition.reason });
            const now = yield* nowIso;
            const next = withStanding(current, transition.standing, now);
            if (move === "run") {
              if (
                approval != null &&
                (approval.planVersion !== current.plan?.version ||
                  approval.goalVersion !== current.goal?.version)
              )
                return yield* GoalTransitionRefused.make({ reason: "plan_outdated" });
              yield* approveGoalOverlay(sessionId, approval);
            }
            return yield* save(sessionId, {
              ...next,
              stageOnly: move === "goal" && (stageOnly ?? current.stageOnly),
              history: [
                ...next.history,
                event(current, "phase_changed", `${current.phase} -> ${next.phase}`, now),
              ],
            });
          }),
        ),

      controlGoal: (sessionId: string, action: GoalAction) =>
        transacted(
          Effect.gen(function* () {
            const current = yield* get(sessionId);
            const state = transitionState(current);
            const transition = Match.value(action).pipe(
              Match.when("pause", () => goalTransitions.GoalPaused(state, GoalEvent.GoalPaused())),
              Match.when("resume", () =>
                goalTransitions.GoalResumed(state, GoalEvent.GoalResumed()),
              ),
              Match.when("stop", () => goalTransitions.GoalStopped(state, GoalEvent.GoalStopped())),
              Match.exhaustive,
            );
            if (transition._tag === "Refused")
              return yield* GoalTransitionRefused.make({ reason: transition.reason });
            const now = yield* nowIso;
            const kind =
              action === "pause"
                ? "goal_paused"
                : action === "resume"
                  ? "goal_resumed"
                  : "goal_stopped";
            const detail =
              action === "pause"
                ? "Paused by the user"
                : action === "resume"
                  ? "Resumed by the user"
                  : "Stopped by the user";
            const next = withStanding(current, transition.standing, now);
            return yield* save(sessionId, {
              ...next,
              stageOnly: action === "stop" ? false : next.stageOnly,
              history: [...next.history, event(current, kind, detail, now)],
            });
          }),
        ),

      /** Tool admission only records a durable request; never claims a new Goal was saved. */
      requestNewGoal: (sessionId: string, runId: string, input: StartNewGoal) =>
        transacted(
          Effect.gen(function* () {
            const payload = yield* encodeRequest(input);
            const existing = yield* requestOf(runId);
            if (Option.isSome(existing)) {
              // Compare canonical encodings so a request stored with another key order still matches.
              const stored = yield* encodeRequest(
                yield* decodeRequest(existing.value.payload_json),
              );
              if (stored === payload && existing.value.status === "accepted")
                return { status: "accepted" as const, runId };
              return yield* refuseNewGoal("transition_pending");
            }
            const run = Option.getOrUndefined(yield* runOf(runId));
            if (!(runId.length > 0) || run?.thread_id !== sessionId || run.status !== "running")
              return yield* refuseNewGoal("run_end_uncertain");
            if (yield* pendingNewGoal(sessionId)) return yield* refuseNewGoal("transition_pending");
            yield* checkNewGoal(sessionId, input, GoalEvent.NewGoalRequested(), runId);
            const binding = Option.getOrUndefined(yield* bindingOf(runId));
            const revision = yield* latestRevision(sessionId);
            if (
              Option.isNone(revision) ||
              (binding !== undefined &&
                (binding.session_id !== sessionId ||
                  binding.goal_instance_id !== input.previousGoalInstanceId ||
                  binding.goal_state_revision_id !== revision.value.id))
            )
              return yield* refuseNewGoal("goal_state_changed");
            yield* sql`INSERT INTO new_goal_requests
            (run_id, session_id, previous_goal_instance_id, source_revision_id,
             payload_json, status, created_at)
            VALUES (${runId}, ${sessionId}, ${input.previousGoalInstanceId}, ${revision.value.id},
              ${payload}, 'accepted', ${yield* nowIso})`;
            return { status: "accepted" as const, runId };
          }),
        ).pipe(
          Effect.tapErrorTag("NewGoalTransitionRefused", ({ reason }) =>
            Effect.logWarning("New Goal request refused", { sessionId, runId, reason }),
          ),
        ),

      /** Repeating it changes nothing. A failed or missing run can never apply its intent. */
      resolveNewGoalRequest: (sessionId: string, runId: string) =>
        completeRequest(
          sessionId,
          runId,
          // The request of a run waiting for an approval in this process stays until it finishes.
          ({ status }) => status === "running" || status === "interrupted",
        ),

      /**
       * Resolves every accepted request at startup. No run of an earlier process can still finish,
       * so only a completed run applies its request. Returns how many were resolved.
       */
      resolveAbandonedNewGoalRequests: mapStoreFailure(acceptedRequests()).pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows,
            ({ session_id: sessionId, run_id: runId }) =>
              completeRequest(sessionId, runId, () => false),
            { concurrency: 1 },
          ),
        ),
        Effect.map((resolved) => resolved.length),
      ),

      writeGoal: (sessionId: string, input: WriteGoal) =>
        change(sessionId, (current) => reviseGoal(sessionId, current, input)),

      /**
       * Applies a run's small Goal edits in order to the Goal version it read and saves the result
       * as one next version, as {@link writeGoal} would save it. A refused edit saves none of them.
       */
      editGoal: (sessionId: string, input: EditGoal) =>
        change(sessionId, (current) =>
          Effect.flatMap(applyGoalEdits(current.goal, input), (goal) =>
            reviseGoal(sessionId, current, goal),
          ),
        ),

      writePlan: (sessionId: string, input: WritePlan, author?: BoardAuthor) =>
        verifyPlanDependencies(input.goalTasks).pipe(
          Effect.andThen(() =>
            change(
              sessionId,
              (current) =>
                verifyPlanExpectedResultRefs(
                  current.goal?.expectedResults ?? [],
                  input.goalTasks,
                ).pipe(
                  Effect.andThen(nowIso),
                  Effect.bindTo("now"),
                  Effect.bind("approval", ({ now }) =>
                    approvalFor(sessionId, current, author, now),
                  ),
                  Effect.map(({ now, approval }) => {
                    const previous = HashMap.fromIterable(
                      Iterable.map(current.plan?.goalTasks ?? [], (goalTask) => [
                        goalTask.id,
                        goalTask,
                      ]),
                    );
                    const plan: PlanArtifact = {
                      ...input,
                      goalTasks: goalTaskStatuses(
                        input.goalTasks.map((goalTask) => {
                          const replanned = {
                            ...goalTask,
                            status: "pending" as const,
                            evidence: [],
                          };
                          const prior = Option.getOrUndefined(HashMap.get(previous, goalTask.id));
                          return prior === undefined
                            ? {
                                ...replanned,
                                ...optionalProperty("approval", Option.getOrUndefined(approval)),
                              }
                            : {
                                ...goalTaskContract(prior),
                                ...optionalProperty("suspended", prior.suspended),
                                ...optionalProperty("approval", prior.approval),
                                ...goalTask,
                                ...replannedProgress(prior, goalTask),
                              };
                        }),
                      ),
                      evidence: [],
                      verification: verificationDefault,
                      version: (current.plan?.version ?? 0) + 1,
                      goalVersion: current.goal?.version ?? 0,
                      updatedAt: now,
                    };
                    const { standing } = goalTransitions.PlanEdited(
                      transitionState(current),
                      GoalEvent.PlanEdited({
                        status: input.status,
                        ...progressOfGoalTasks(plan.goalTasks),
                      }),
                    );
                    const kind = current.plan === null ? "plan_updated" : "plan_replanned";
                    const planned = withStanding(
                      {
                        ...current,
                        plan,
                        history: [
                          ...current.history,
                          event(current, kind, `plan v${plan.version} (${plan.status})`, now),
                        ],
                      },
                      standing,
                      now,
                    );
                    return planned.phase === current.phase
                      ? planned
                      : {
                          ...planned,
                          history: [
                            ...planned.history,
                            event(
                              planned,
                              "phase_changed",
                              `${current.phase} -> ${planned.phase} (plan revised)`,
                              now,
                            ),
                          ],
                        };
                  }),
                  Effect.tap(() =>
                    renewReplacedGoalTasks(
                      sessionId,
                      current.plan?.goalTasks ?? [],
                      input.goalTasks,
                    ),
                  ),
                ),
              author,
            ),
          ),
        ),

      /**
       * Records that the board sorted its Goal tasks for Goal `goalVersion`: the Plan made for an
       * earlier version now follows it. Unchanged when the Goal moved on or the Plan already
       * follows it.
       */
      goalTasksReclassified: (sessionId: string, goalVersion: number, author: BoardAuthor) =>
        change(
          sessionId,
          Effect.fnUntraced(function* (current) {
            const transition = goalTransitions.GoalTasksReclassified(
              transitionState(current),
              GoalEvent.GoalTasksReclassified(),
            );
            if (
              transition._tag === "Refused" ||
              current.plan === null ||
              current.goal?.version !== goalVersion
            )
              return current;
            const now = yield* nowIso;
            return {
              ...current,
              plan: { ...current.plan, goalVersion, updatedAt: now },
              history: [
                ...current.history,
                event(
                  current,
                  "board_updated",
                  `plan v${current.plan.version} follows goal v${goalVersion}: Goal tasks reclassified`,
                  now,
                ),
              ],
            };
          }),
          author,
        ),

      /**
       * Completes the Goal and its Plan once the verifier judged every expected result met. `met`
       * are the standings it judged, for the Goal and Plan versions it read; a later version, or a
       * Goal that may not complete now, is left as it is for the next look. True when it completed.
       */
      completeFromExpectedResults: (
        sessionId: string,
        judged: {
          readonly goalVersion: number;
          readonly planVersion: number;
          readonly met: ReadonlyArray<{
            readonly expectedResultId: string;
            readonly summary: string;
          }>;
        },
        author: BoardAuthor,
      ) =>
        transacted(
          Effect.gen(function* () {
            const current = yield* get(sessionId);
            if (
              current.goal?.version !== judged.goalVersion ||
              current.plan?.version !== judged.planVersion
            )
              return false;
            const transition = goalTransitions.ExpectedResultsMet(
              transitionState(current),
              GoalEvent.ExpectedResultsMet(),
            );
            if (transition._tag === "Refused") return false;
            const now = yield* nowIso;
            const verification = {
              status: "passed" as const,
              summary: "The verifier judged every Goal expected result met.",
              evidence: judged.met.map(
                ({ expectedResultId, summary }) => `${expectedResultId}: ${summary}`,
              ),
              recoveryPhase: null,
              updatedAt: now,
            };
            const next = withStanding(
              {
                ...current,
                goal: { ...current.goal, verification, updatedAt: now },
                plan: { ...current.plan, verification, updatedAt: now },
              },
              transition.standing,
              now,
            );
            const verified = event(
              current,
              "verification_recorded",
              `goal completed: expected results ${judged.met.map(({ expectedResultId }) => expectedResultId).join(", ")} met`,
              now,
            );
            const history = [...current.history, verified];
            yield* save(
              sessionId,
              {
                ...next,
                history:
                  next.phase === current.phase
                    ? history
                    : [
                        ...history,
                        event(
                          { ...current, history },
                          "phase_changed",
                          `${current.phase} -> ${next.phase} (goal completed)`,
                          now,
                        ),
                      ],
              },
              author,
            );
            return true;
          }),
        ),

      /**
       * Ends the Plan without completing it, with the author's reason. Refused when there is no
       * Plan or it already ended.
       */
      closePlan: (sessionId: string, reason: string, author?: BoardAuthor) =>
        transacted(
          Effect.gen(function* () {
            const current = yield* get(sessionId);
            const transition = goalTransitions.PlanClosed(
              transitionState(current),
              GoalEvent.PlanClosed(),
            );
            if (transition._tag === "Refused")
              return yield* BoardEditRefused.make({ reason: transition.reason });
            // The transition refused a missing Plan; this narrows its type.
            if (current.plan === null)
              return yield* BoardEditRefused.make({ reason: "plan_missing" });
            const detail = `plan v${current.plan.version} closed: ${reason}`;
            yield* discardGoalOverlay(sessionId);
            return yield* save(
              sessionId,
              closing(
                current,
                closedPlan(current.plan),
                detail,
                yield* nowIso,
                transition.standing.phase,
              ),
              author,
            );
          }),
        ),

      /**
       * Saves a board change with its author. A user's change to an executing Goal task is stored as a
       * pending request for the planner and leaves the Goal task as it is.
       */
      editBoard: (sessionId: string, edit: BoardEdit, author: BoardAuthor) =>
        transacted(
          Effect.gen(function* () {
            const current = yield* get(sessionId);
            const goalTaskId = `goal-task-${(yield* crypto.uuidV4()).slice(0, 8)}`;
            const planned = yield* planBoardEdit(
              current.plan,
              current.goal?.expectedResults ?? [],
              edit,
              author,
              goalTaskId,
            );
            const now = yield* nowIso;
            return yield* Match.valueTags(planned, {
              Apply: Effect.fnUntraced(function* (change) {
                const next = yield* boardChanged(current, change, now);
                return BoardEditResult.Applied({ state: yield* save(sessionId, next, author) });
              }),
              Request: Effect.fnUntraced(function* ({ goalTaskId, change }) {
                const changeJson = yield* encodeChange(change);
                const inserted = yield* sql<{
                  readonly id: number;
                }>`INSERT INTO board_change_requests
                (session_id, goal_instance_id, goal_task_id, plan_version, change_json, status, created_at)
                VALUES (${sessionId},
                  (SELECT goal_instance_id FROM goal_identities WHERE session_id = ${sessionId}),
                  ${goalTaskId}, ${edit.planVersion}, ${changeJson}, 'pending', ${now})
                RETURNING id`;
                const request: UserChangeRequest = {
                  id: inserted[0]?.id,
                  goalTaskId,
                  planVersion: edit.planVersion,
                  change,
                  status: "pending",
                  reason: null,
                  createdAt: now,
                };
                return BoardEditResult.Requested({ request });
              }),
              Close: Effect.fnUntraced(function* ({ plan, detail }) {
                const standing = yield* boardEdited(current, plan, true);
                const next = closing(current, plan, detail, now, standing.phase);
                yield* discardGoalOverlay(sessionId);
                return BoardEditResult.Applied({ state: yield* save(sessionId, next, author) });
              }),
            });
          }),
        ),

      /**
       * Applies a run's header and Goal task edits in order to the Plan version it read and saves the
       * result as one next version. A refused edit saves none of them.
       */
      editPlan: (sessionId: string, input: PlanEdit, author: BoardAuthor) =>
        transacted(
          Effect.gen(function* () {
            const current = yield* get(sessionId);
            if (current.plan === null)
              return yield* BoardEditRefused.make({ reason: "plan_missing" });
            if (planEnded(current.plan))
              return yield* BoardEditRefused.make({ reason: "plan_closed" });
            if (current.plan.version !== input.planVersion)
              return yield* BoardEditRefused.make({ reason: "plan_version_conflict" });
            const now = yield* nowIso;
            const approval = yield* approvalFor(sessionId, current, author, now);
            const edited = yield* Effect.reduce(
              input.edits ?? [],
              () => ({
                plan: current.plan,
                version: input.planVersion,
                details: Chunk.empty<string>(),
              }),
              (done, item) => {
                const { edit, newGoalTaskId } = boardCommandOf(item, done.version, done.plan);
                return Effect.flatMap(
                  planBoardEdit(
                    done.plan,
                    current.goal?.expectedResults ?? [],
                    edit,
                    author,
                    newGoalTaskId,
                    Option.getOrUndefined(approval),
                  ),
                  (planned) =>
                    BoardEditPlan.$match(planned, {
                      Apply: ({ plan, detail }) =>
                        Effect.succeed({
                          plan,
                          version: plan.version,
                          details: Chunk.append(done.details, detail),
                        }),
                      // A run's own change never waits for the planner, and no edit closes.
                      Request: () => Effect.die("a run's Plan edit was stored as a request"),
                      Close: () => Effect.die("a run's Plan edit closed the Plan"),
                    }),
                );
              },
            );
            if (edited.plan === null)
              return yield* BoardEditRefused.make({ reason: "plan_missing" });
            const headerDetails = [
              ...(input.summary !== undefined ? ["summary updated"] : []),
              ...(input.status !== undefined && current.phase !== "running"
                ? [`status -> ${input.status}`]
                : []),
              ...(input.risks !== undefined ? ["risks updated"] : []),
              ...(input.openQuestions !== undefined ? ["openQuestions updated"] : []),
            ];
            const detail =
              [...Chunk.toReadonlyArray(edited.details), ...headerDetails].join("; ") ||
              `plan v${input.planVersion + 1} edited`;
            const plan: PlanArtifact = {
              ...edited.plan,
              ...optionalProperty("summary", input.summary),
              ...optionalProperty("status", current.phase !== "running" ? input.status : undefined),
              ...optionalProperty("risks", input.risks),
              ...optionalProperty("openQuestions", input.openQuestions),
              version: input.planVersion + 1,
            };
            const next =
              input.status !== undefined && current.phase !== "running"
                ? (() => {
                    const updatedPlan: PlanArtifact = {
                      ...plan,
                      goalVersion: current.goal?.version ?? plan.goalVersion,
                      updatedAt: now,
                    };
                    const { standing } = goalTransitions.PlanEdited(
                      transitionState(current),
                      GoalEvent.PlanEdited({
                        status: input.status,
                        ...progressOfGoalTasks(updatedPlan.goalTasks),
                      }),
                    );
                    return withStanding(
                      {
                        ...current,
                        plan: updatedPlan,
                        history: [
                          ...current.history,
                          event(current, "plan_replanned", detail, now),
                        ],
                      },
                      standing,
                      now,
                    );
                  })()
                : yield* boardChanged(current, { plan, detail }, now);
            return yield* save(sessionId, next, author);
          }),
        ),

      /** Suspends a Goal task not started yet, or resumes it; recorded with its author. */
      setGoalTaskSuspended: (
        sessionId: string,
        change: { readonly goalTaskId: string; readonly suspended: boolean },
        author: BoardAuthor,
      ) =>
        transacted(
          Effect.gen(function* () {
            const current = yield* get(sessionId);
            const now = yield* nowIso;
            const planned = yield* planGoalTaskSuspension(current.plan, change, author, now);
            return yield* save(sessionId, yield* boardChanged(current, planned, now), author);
          }),
        ),

      /**
       * Approves Goal tasks the planner added, or records why the auto mode's reviewer left them to the
       * user. Recorded with its author.
       */
      resolveGoalTaskApproval: (
        sessionId: string,
        goalTaskIds: readonly string[],
        change: GoalTaskApprovalChange,
        author: BoardAuthor,
      ) =>
        transacted(
          Effect.gen(function* () {
            const current = yield* get(sessionId);
            const now = yield* nowIso;
            const planned = yield* planGoalTaskApproval(current.plan, goalTaskIds, change);
            return yield* save(sessionId, yield* boardChanged(current, planned, now), author);
          }),
        ),

      /**
       * Moves a Goal task's status with its author. Refused when the Goal task is no longer in `from`, so
       * two authors racing for the same Goal task cannot both win.
       */
      transitionGoalTask: (
        sessionId: string,
        transition: GoalTaskTransition,
        author: BoardAuthor,
      ) =>
        transacted(
          Effect.gen(function* () {
            const current = yield* get(sessionId);
            const planned = yield* planGoalTaskTransition(current.plan, transition);
            const now = yield* nowIso;
            return yield* save(sessionId, yield* boardChanged(current, planned, now), author);
          }),
        ),
    };
  });

/** Versioned Goal/Plan artifacts and their execution history, scoped to a session. */
export class GoalStates extends Context.Service<
  GoalStates,
  Effect.Success<ReturnType<typeof make>>
>()("memory-agent/goals/goal-state/GoalStates") {
  static readonly layer = Layer.effect(GoalStates, make()).pipe(
    Layer.provide(Layer.merge(NodeCrypto.layer, Wiki.layer)),
  );
  /** CompatibleEndpoint code rollback disables only the new action; never deletes history or lowers schema. */
  static readonly layerWithOptions = (options: { readonly allowNewGoal: boolean }) =>
    Layer.effect(GoalStates, make(options)).pipe(
      Layer.provide(Layer.merge(NodeCrypto.layer, Wiki.layer)),
    );
}
