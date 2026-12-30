import {
  Array as EffectArray,
  Clock,
  Context,
  Data,
  DateTime,
  Effect,
  HashMap,
  HashSet,
  Iterable,
  Layer,
  Match,
  Option,
  PubSub,
  Schema,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, type SqlError, type Statement } from "effect/sql";
import { NodeCrypto } from "@effect/platform-node";
import { plannerRequestWrites } from "../sessions/model-notices.ts";
import type { PlannerRequestReason } from "./planner-requests.ts";
import { UserChange, UserChangeRequestStatus } from "../goals/board-edit-rules.ts";
import { GoalTaskStatus } from "../goals/goal-task.ts";
import {
  GoalTaskFailure,
  GoalTaskPendingReason,
  GoalTaskDecisionRequestReason,
} from "./goal-task-failure-reasons.ts";
import { GoalChange, BoardMode } from "./contracts.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

export { GoalChange, BoardMode } from "./contracts.ts";

/**
 * Durable board execution records on the owner connection: which Goal instances run as a board,
 * each Goal task attempt (one DurableQueue item) and its result, the agent runs a delivery started, and
 * the failure progress of each Goal task.
 */

/** What a Goal task attempt ended with. The queue handler records it; Goal orchestration takes it up. */
export const GoalTaskAttemptResult = JsonTaggedUnion({
  /** The agent finished; its work is committed to the Goal task branch when there was any. */
  Completed: {
    report: Schema.String,
    commit: Schema.NullOr(Schema.String),
  },
  /** The agent or the Goal task's worktree failed. */
  Failed: { failure: GoalTaskFailure },
  /** The session moved to another Goal instance before the item ran; nothing ran. */
  Superseded: {},
  /** The Goal task left in_progress, or Goal orchestration stopped the attempt. */
  Stopped: { goalTaskStatus: Schema.NullOr(GoalTaskStatus) },
  /** The agent stopped the Goal task with request_goal_task_decision; no failure penalty and nothing committed. */
  DecisionRequested: { reason: GoalTaskDecisionRequestReason },
  /**
   * The Goal task was to start on the work of predecessors still in verify, and that work is not there
   * to start on: it conflicts, or a predecessor went back to work. No agent ran.
   */
  DependenciesUnmet: {},
});
export type GoalTaskAttemptResult = typeof GoalTaskAttemptResult.Type;

export interface BoardGoal {
  readonly goalInstanceId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  /** `sequential` when the project cannot have worktrees: one Goal task at a time in the project. */
  readonly mode: BoardMode;
  /** The Goal version the board was last classified against. */
  readonly goalVersion: number;
  readonly goalChange: GoalChange | null;
  readonly planner: PlannerRounds;
  readonly active: boolean;
}

/**
 * Where a board's planner stands. `rounds` is how many times in a row the board woke it for work
 * (an open expected result, a replan, a failed Goal Verification, a regression) while no new
 * expected result was met, and `met` how many were met then. `situation` is what Goal orchestration last
 * looked at, or null before its first look and after the user spoke: Goal orchestration asks the planner
 * once per situation.
 */
export interface PlannerRounds {
  readonly rounds: number;
  readonly met: number;
  readonly situation: string | null;
}

/** How many times in a row the board wakes its planner without a newly met expected result. */
const maxPlannerRounds = 3;

/**
 * Whether the board stopped waking its planner: it woke it `maxPlannerRounds` times and no new
 * expected result was met. A user statement in the conversation counts again from zero.
 */
export const plannerStalled = (planner: PlannerRounds) => planner.rounds > maxPlannerRounds;

export interface GoalTaskAttemptKey {
  readonly goalInstanceId: string;
  readonly goalTaskId: string;
  readonly attemptNo: number;
}

export interface GoalTaskAttempt extends GoalTaskAttemptKey {
  readonly sessionId: string;
  readonly goalVersion: number;
  readonly planVersion: number;
  readonly result: GoalTaskAttemptResult | null;
  readonly handled: boolean;
}

/**
 * How a Goal task delivery that starts now follows the attempt's earlier one.
 * Not a count: only whether the attempt was delivered before and
 * whether that delivery left a run of its agent.
 */
type GoalTaskDelivery = Data.TaggedEnum<{
  /** The attempt's first delivery. */
  First: {};
  /** A delivery after the first one was cut off, or after a delivery again that left a run. */
  Again: {};
  /** A delivery again was cut off before it left a run of its agent: it got nowhere. */
  Stalled: {};
}>;
const GoalTaskDelivery = Data.taggedEnum<GoalTaskDelivery>();

/** Where a Goal task stands on its failure progress and how its agent conversation is named. */
export interface GoalTaskProgress {
  readonly failureStreak: number;
  readonly replans: number;
  readonly generation: number;
  /** Clock milliseconds before which the Goal task is not assigned again. */
  readonly notBefore: number | null;
  readonly reason: GoalTaskPendingReason | null;
  /** The Goal branch commit the Goal task's work landed as; null before the Goal task merge. */
  readonly commitSha: string | null;
  /**
   * Goal branch conflicts the Goal task was sent to resolve in its worktree since it last joined the
   * Goal branch or a person answered about one.
   */
  readonly conflictRounds: number;
  /** Changes applied to the Goal task that its next attempt is told about. */
  readonly notes: readonly string[];
}

/** A Goal task attempt whose queue item the queue dead-lettered. */
export interface DeadLetteredAttempt extends GoalTaskAttemptKey {
  readonly itemId: string;
}

export const BoardStorageReason = JsonTaggedUnion({
  /** The database or a stored row failed; `cause` has the SQL or decode error. */
  Storage: {},
  /** A value the owner made did not encode for storage. */
  Encode: {},
  /** A record the owner just stored or read is not there. */
  Missing: {},
});
export type BoardStorageReason = typeof BoardStorageReason.Type;

export class BoardStorageFailed extends Schema.TaggedError<
  BoardStorageFailed,
  { readonly brand: unique symbol }
>()("BoardStorageFailed", {
  operation: Schema.Literals([
    "goal",
    "attempt",
    "run",
    "goal_task",
    "dead_letters",
    "change_request",
    "decision",
  ]),
  reason: BoardStorageReason,
  cause: Schema.optional(Schema.Defect()),
}) {}

const GoalRow = Schema.Struct({
  goal_instance_id: Schema.String,
  session_id: Schema.String,
  project_id: Schema.String,
  project_root: Schema.String,
  mode: BoardMode,
  goal_version: Schema.Int,
  goal_change_json: Schema.NullOr(Schema.fromJsonString(GoalChange)),
  planner_rounds: Schema.Int,
  planner_met: Schema.Int,
  planner_situation: Schema.NullOr(Schema.String),
  status: Schema.Literals(["active", "stopped"]),
});
const StoredAttempt = Schema.Struct({
  goalInstanceId: Schema.String,
  goalTaskId: Schema.String,
  attemptNo: Schema.Int,
  sessionId: Schema.String,
  goalVersion: Schema.Int,
  planVersion: Schema.Int,
  result: Schema.NullOr(Schema.fromJsonString(GoalTaskAttemptResult)),
  handled: Schema.BooleanFromBit,
});
const StoredProgress = Schema.fromJsonString(
  Schema.Struct({
    failureStreak: Schema.Int,
    replans: Schema.Int,
    generation: Schema.Int,
    notBefore: Schema.NullOr(Schema.Finite),
    reason: Schema.NullOr(GoalTaskPendingReason),
    commitSha: Schema.NullOr(Schema.String),
    conflictRounds: Schema.Int,
    notes: Schema.Array(Schema.String),
  }),
);
const NumberRow = Schema.Struct({ value: Schema.NullOr(Schema.Finite) });
const GoalTaskExecutionRow = Schema.Struct({
  subagentRunId: Schema.String,
  attemptNo: Schema.Int,
  generation: Schema.NullOr(Schema.Int),
});
const DeliveryRow = Schema.Struct({
  delivery: Schema.NullOr(Schema.Literals(["first", "again"])),
  stored_run: Schema.NullOr(Schema.String),
});
const ChangeRequestRow = Schema.Struct({
  id: Schema.Int,
  goal_task_id: Schema.String,
  change_json: Schema.fromJsonString(UserChange),
  status: UserChangeRequestStatus,
});
const DeadRow = Schema.Struct({
  itemId: Schema.String,
  goalInstanceId: Schema.String,
  goalTaskId: Schema.String,
  attemptNo: Schema.Int,
});
const ProjectRootRow = Schema.Struct({ projectRoot: Schema.String });
const encodeResult = Schema.encodeEffect(Schema.fromJsonString(GoalTaskAttemptResult));
const encodeGoalChange = Schema.encodeEffect(Schema.fromJsonString(GoalChange));
const encodeNotes = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeReason = Schema.encodeEffect(
  Schema.NullOr(Schema.fromJsonString(GoalTaskPendingReason)),
);

const toGoal = (row: typeof GoalRow.Type): BoardGoal => ({
  goalInstanceId: row.goal_instance_id,
  sessionId: row.session_id,
  projectId: row.project_id,
  projectRoot: row.project_root,
  mode: row.mode,
  goalVersion: row.goal_version,
  goalChange: row.goal_change_json,
  planner: { rounds: row.planner_rounds, met: row.planner_met, situation: row.planner_situation },
  active: row.status === "active",
});
const freshProgress: GoalTaskProgress = {
  failureStreak: 0,
  replans: 0,
  generation: 1,
  notBefore: null,
  reason: null,
  commitSha: null,
  conflictRounds: 0,
  notes: [],
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* SecureRandom.SecureRandom;
  const plannerRequests = plannerRequestWrites(sql);
  const now = Clock.currentTimeMillis;
  // Goal instances with a newly recorded result, for whoever waits on them in this process.
  const recorded = yield* PubSub.unbounded<string>();
  const failed =
    (operation: BoardStorageFailed["operation"]) =>
    (cause: SqlError.SqlError | Schema.SchemaError) =>
      BoardStorageFailed.make({
        operation,
        reason: BoardStorageReason.cases.Storage.make({}),
        cause,
      });
  const unencoded = (operation: BoardStorageFailed["operation"]) => (cause: Schema.SchemaError) =>
    BoardStorageFailed.make({
      operation,
      reason: BoardStorageReason.cases.Encode.make({}),
      cause,
    });
  const rows =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
    <A, E, R>(query: Effect.Effect<ReadonlyArray<A>, E, R>) =>
      Effect.flatMap(query, Schema.decodeUnknownEffect(Schema.Array(schema)));

  /** Boards `k` with their Goal instance's session and its project. */
  const boards = sql`SELECT k.*, g.session_id, s.project_id FROM goal_boards k
    JOIN goal_instances g ON g.goal_instance_id = k.goal_instance_id
    JOIN sessions s ON s.id = g.session_id`;
  /** Attempts `attempt` with their Goal instance's session. */
  const attempts = sql`SELECT attempt.goal_instance_id AS "goalInstanceId",
      attempt.goal_task_id AS "goalTaskId", attempt.attempt_no AS "attemptNo", goal.session_id AS "sessionId",
      attempt.goal_version AS "goalVersion", attempt.plan_version AS "planVersion",
      attempt.result_json AS result, attempt.handled
    FROM goal_task_attempts attempt
    JOIN goal_instances goal ON goal.goal_instance_id = attempt.goal_instance_id`;
  /** A `goal_tasks` row's progress as one JSON object. */
  const progressObject = sql`json_object('failureStreak', failure_streak, 'replans', replans,
    'generation', generation, 'notBefore', not_before, 'reason', json(reason),
    'commitSha', commit_sha, 'conflictRounds', conflict_rounds, 'notes', json(notes_json))`;
  /** Boards that meet every condition, oldest first. */
  const goals = (conditions: ReadonlyArray<Statement.Fragment>) =>
    sql`${boards} WHERE ${sql.and(conditions)} ORDER BY k.created_at`.pipe(
      rows(GoalRow),
      Effect.mapBoth({
        onSuccess: (found) => found.map(toGoal),
        onFailure: failed("goal"),
      }),
    );

  const running: Statement.Fragment = sql`k.status = 'active'`;
  /** Dead-lettered items of a queue that meet every condition, oldest first. */
  const deadLettered = (queueName: string, conditions: ReadonlyArray<Statement.Fragment>) =>
    sql`SELECT q.id AS "itemId", a.goal_instance_id AS "goalInstanceId", a.goal_task_id AS "goalTaskId",
          a.attempt_no AS "attemptNo"
        FROM persisted_queue_items q JOIN goal_task_attempts a ON a.queue_item_id = q.id
        WHERE ${sql.and([sql`q.queue_name = ${queueName}`, sql`q.state = 'failed'`, ...conditions])}
        ORDER BY q.updated_at, q.sequence`.pipe(
      rows(DeadRow),
      Effect.mapError(failed("dead_letters")),
    );

  const attempt = (key: GoalTaskAttemptKey) =>
    sql`${attempts} WHERE attempt.goal_instance_id = ${key.goalInstanceId}
        AND attempt.goal_task_id = ${key.goalTaskId} AND attempt.attempt_no = ${key.attemptNo}`.pipe(
      rows(StoredAttempt),
      Effect.mapBoth({
        onSuccess: (found): Option.Option<GoalTaskAttempt> => Option.fromUndefinedOr(found[0]),
        onFailure: failed("attempt"),
      }),
    );

  const progress = (goalInstanceId: string, goalTaskId: string) =>
    sql`SELECT ${progressObject} AS progress FROM goal_tasks
        WHERE goal_instance_id = ${goalInstanceId} AND goal_task_id = ${goalTaskId}`.pipe(
      rows(Schema.Struct({ progress: StoredProgress })),
      Effect.mapBoth({
        onSuccess: (found): GoalTaskProgress =>
          Option.match(Option.fromUndefinedOr(found[0]), {
            onNone: () => freshProgress,
            onSome: (stored) => stored.progress,
          }),
        onFailure: failed("goal_task"),
      }),
    );

  return {
    /** Every Goal instance whose board is running, oldest first. */
    activeGoals: goals([running]),

    /** The conversation's running boards, oldest first. */
    activeGoalsOfSession: (sessionId: string) => goals([running, sql`g.session_id = ${sessionId}`]),

    /** The project's running boards, oldest first. */
    activeGoalsOfProject: (projectId: string) => goals([running, sql`s.project_id = ${projectId}`]),

    /** Every running board but this Goal's, oldest first. */
    otherActiveGoals: (goalInstanceId: string) =>
      goals([running, sql`k.goal_instance_id <> ${goalInstanceId}`]),

    /** Every running board in its own worktrees but this Goal's, oldest first. */
    otherActiveWorktreeGoals: (goalInstanceId: string) =>
      goals([running, sql`k.goal_instance_id <> ${goalInstanceId}`, sql`k.mode = 'worktree'`]),

    /** The project folders of running boards in their own worktrees, each once, oldest first. */
    activeWorktreeRoots: sql`SELECT k.project_root AS "projectRoot" FROM (${boards}) k
        WHERE k.status = 'active' AND k.mode = 'worktree'
        GROUP BY k.project_root ORDER BY min(k.created_at), k.project_root`.pipe(
      rows(ProjectRootRow),
      Effect.mapError(failed("goal")),
    ),

    goal: (goalInstanceId: string) =>
      Effect.map(goals([sql`k.goal_instance_id = ${goalInstanceId}`]), (found) =>
        Option.fromUndefinedOr(found[0]),
      ),

    /** Starts (or restarts) running a Goal instance as a board. An existing row keeps its state. */
    registerGoal: Effect.fn("GoalTaskAttempts.registerGoal")(function* (
      goal: Omit<BoardGoal, "goalChange" | "planner" | "active" | "sessionId" | "projectId">,
    ) {
      const at = yield* now;
      yield* sql`INSERT INTO goal_boards
          (goal_instance_id, project_root, mode, goal_version, goal_change_json, status, created_at,
           updated_at)
          VALUES (${goal.goalInstanceId}, ${goal.projectRoot}, ${goal.mode}, ${goal.goalVersion},
            NULL, 'active', ${at}, ${at})
          ON CONFLICT(goal_instance_id) DO UPDATE SET status = 'active', updated_at = ${at}`.pipe(
        Effect.mapError(failed("goal")),
      );
    }),

    stopGoal: (goalInstanceId: string) =>
      Effect.flatMap(now, (at) =>
        sql`UPDATE goal_boards SET status = 'stopped', updated_at = ${at}
            WHERE goal_instance_id = ${goalInstanceId}`.pipe(Effect.mapError(failed("goal"))),
      ),

    /** Holds or releases new assignments, and records the Goal version Goal tasks now follow. */
    setGoalChange: Effect.fn("GoalTaskAttempts.setGoalChange")(function* (
      goalInstanceId: string,
      goalChange: GoalChange | null,
      goalVersion: number,
    ) {
      const at = yield* now;
      const json =
        goalChange === null
          ? null
          : yield* encodeGoalChange(goalChange).pipe(Effect.mapError(unencoded("goal")));
      yield* sql`UPDATE goal_boards SET goal_change_json = ${json}, goal_version = ${goalVersion},
            updated_at = ${at} WHERE goal_instance_id = ${goalInstanceId}`.pipe(
        Effect.mapError(failed("goal")),
      );
    }),

    /**
     * Records where the Goal's planner stands. `call` is given when the situation Goal orchestration looked
     * at changed: the board's planner requests of the Goal that still wait are dropped, and the reasons in
     * `call`, when there are any, wait as the new call. Both are stored together.
     */
    recordPlanner: (
      goal: Pick<BoardGoal, "goalInstanceId" | "sessionId">,
      planner: PlannerRounds,
      call: Option.Option<ReadonlyArray<PlannerRequestReason>>,
    ) =>
      Effect.gen(function* () {
        const at = yield* now;
        yield* sql`UPDATE goal_boards SET planner_rounds = ${planner.rounds},
            planner_met = ${planner.met}, planner_situation = ${planner.situation},
            updated_at = ${at}
            WHERE goal_instance_id = ${goal.goalInstanceId}`;
        yield* Option.match(call, {
          onNone: () => Effect.void,
          onSome: (reasons) =>
            Effect.flatMap(crypto.uuidV7(), (id) =>
              plannerRequests.replace({
                id,
                sessionId: goal.sessionId,
                request: { _tag: "PlannerRequest", goalInstanceId: goal.goalInstanceId, reasons },
              }),
            ),
        });
      }).pipe(sql.withTransaction, Effect.mapError(failed("goal"))),

    /** The next attempt number of a Goal task, from what is stored. */
    nextAttemptNo: (goalInstanceId: string, goalTaskId: string) =>
      sql`SELECT MAX(attempt_no) AS value FROM goal_task_attempts
          WHERE goal_instance_id = ${goalInstanceId} AND goal_task_id = ${goalTaskId}`.pipe(
        rows(NumberRow),
        Effect.mapBoth({
          onSuccess: (found) => (found[0]?.value ?? 0) + 1,
          onFailure: failed("attempt"),
        }),
      ),

    /** Stores an attempt before its queue item is offered; offering the same key again is a no-op. */
    open: Effect.fn("GoalTaskAttempts.open")(function* (
      attempt: Omit<GoalTaskAttempt, "result" | "handled" | "sessionId">,
    ) {
      const at = yield* now;
      yield* sql`INSERT OR IGNORE INTO goal_task_attempts
          (goal_instance_id, goal_task_id, attempt_no, goal_version, plan_version, result_json,
           handled, created_at, updated_at)
          VALUES (${attempt.goalInstanceId}, ${attempt.goalTaskId}, ${attempt.attemptNo},
            ${attempt.goalVersion}, ${attempt.planVersion}, NULL, 0, ${at}, ${at})`.pipe(
        Effect.mapError(failed("attempt")),
      );
    }),

    attempt,

    /** Signals each time a result of the Goal instance is recorded in this process. */
    recordedResults: (goalInstanceId: string) =>
      Stream.fromPubSub(recorded).pipe(
        Stream.filter((goal) => goal === goalInstanceId),
        Stream.map(() => undefined),
      ),

    /** Attempts Goal orchestration has not taken up yet: running ones and finished ones. */
    pending: (goalInstanceId: string) =>
      sql`${attempts} WHERE attempt.goal_instance_id = ${goalInstanceId}
          AND attempt.handled = 0 ORDER BY attempt.created_at, attempt.goal_task_id`.pipe(
        rows(StoredAttempt),
        Effect.mapBoth({
          onSuccess: (found): ReadonlyArray<GoalTaskAttempt> => found,
          onFailure: failed("attempt"),
        }),
      ),

    /** Offered attempts without a recorded result, per active Goal: the slots each one holds. */
    outstanding: sql`SELECT a.goal_instance_id, COUNT(*) AS value FROM goal_task_attempts a
        JOIN goal_boards g ON g.goal_instance_id = a.goal_instance_id
        WHERE g.status = 'active' AND a.result_json IS NULL
        GROUP BY a.goal_instance_id`.pipe(
      rows(Schema.Struct({ goal_instance_id: Schema.String, value: Schema.Int })),
      Effect.mapBoth({
        onSuccess: (found): HashMap.HashMap<string, number> =>
          HashMap.fromIterable(Iterable.map(found, (row) => [row.goal_instance_id, row.value])),
        onFailure: failed("attempt"),
      }),
    ),

    /** The handler's record of how an attempt ended. The first record stays. */
    recordResult: Effect.fn("GoalTaskAttempts.recordResult")(function* (
      key: GoalTaskAttemptKey,
      result: GoalTaskAttemptResult,
    ) {
      const at = yield* now;
      const json = yield* encodeResult(result).pipe(Effect.mapError(unencoded("attempt")));
      yield* sql`UPDATE goal_task_attempts SET result_json = ${json}, updated_at = ${at}
          WHERE goal_instance_id = ${key.goalInstanceId} AND goal_task_id = ${key.goalTaskId}
            AND attempt_no = ${key.attemptNo} AND result_json IS NULL`.pipe(
        Effect.mapError(failed("attempt")),
      );
      yield* PubSub.publish(recorded, key.goalInstanceId);
    }),

    markHandled: (key: GoalTaskAttemptKey) =>
      Effect.flatMap(now, (at) =>
        sql`UPDATE goal_task_attempts SET handled = 1, updated_at = ${at}
            WHERE goal_instance_id = ${key.goalInstanceId} AND goal_task_id = ${key.goalTaskId}
              AND attempt_no = ${key.attemptNo}`.pipe(Effect.mapError(failed("attempt"))),
      ),

    /**
     * Names an agent run a delivery started, before the agent can do anything, with the
     * generation of the agent conversation it runs in. The run tells its agent the attempt's
     * `notes`, so they leave the Goal task with it: an attempt that ends before any agent ran loses
     * none. Notes added to the Goal task since the attempt was offered stay.
     */
    registerRun: Effect.fn("GoalTaskAttempts.registerRun")(function* (
      key: GoalTaskAttemptKey,
      generation: number,
      run: { readonly subagentRunId: string; readonly traceAttemptId: string | null },
      notes: readonly string[],
    ) {
      const at = yield* now;
      const told = yield* encodeNotes(notes).pipe(Effect.mapError(unencoded("run")));
      yield* Effect.gen(function* () {
        yield* sql`INSERT OR IGNORE INTO goal_task_runs
            (run_id, goal_instance_id, goal_task_id, attempt_no, generation, trace_attempt_id,
              created_at)
            VALUES (${run.subagentRunId}, ${key.goalInstanceId}, ${key.goalTaskId}, ${key.attemptNo},
              ${generation}, ${run.traceAttemptId}, ${at})`;
        // The delivery's own run, so the next delivery of the attempt sees whether it left one.
        yield* sql`UPDATE goal_task_attempts SET delivery_run_id = ${run.subagentRunId}, updated_at = ${at}
            WHERE goal_instance_id = ${key.goalInstanceId} AND goal_task_id = ${key.goalTaskId}
              AND attempt_no = ${key.attemptNo}`;
        // Only while the Goal task still begins with them: an attempt's second run finds them gone.
        yield* sql`UPDATE goal_tasks SET notes_json = (
              SELECT json_group_array(kept.value ORDER BY kept.key) FROM json_each(notes_json) kept
              WHERE kept.key >= json_array_length(${told}))
            WHERE goal_instance_id = ${key.goalInstanceId} AND goal_task_id = ${key.goalTaskId}
              AND NOT EXISTS (
                SELECT 1 FROM json_each(${told}) told
                LEFT JOIN json_each(goal_tasks.notes_json) kept ON kept.key = told.key
                WHERE kept.value IS NOT told.value)`;
      }).pipe(sql.withTransaction, Effect.mapError(failed("run")));
    }),

    /**
     * Records the delivery of an attempt that starts now and tells how it follows the attempt's
     * earlier delivery. An item is delivered again after a crash, a failure to record its result
     * or a storage failure, and each is told apart the same way. A delivery again that registered
     * no run, or a run with no `chat_runs` row, left no run of its agent: one cut between
     * registering its run and the run being recorded got nowhere either. A stalled delivery writes
     * nothing; it ends the attempt without running the agent.
     */
    startDelivery: (key: GoalTaskAttemptKey) =>
      Effect.gen(function* () {
        const found = yield* sql`SELECT a.delivery, r.run_id AS stored_run
            FROM goal_task_attempts a LEFT JOIN chat_runs r ON r.run_id = a.delivery_run_id
            WHERE a.goal_instance_id = ${key.goalInstanceId} AND a.goal_task_id = ${key.goalTaskId}
              AND a.attempt_no = ${key.attemptNo}`.pipe(rows(DeliveryRow));
        const row = found[0];
        const delivery = Match.value(row?.delivery ?? null).pipe(
          Match.when(Match.null, () => GoalTaskDelivery.First()),
          Match.when("first", () => GoalTaskDelivery.Again()),
          // After a delivery again, the next one goes on only when that one left a run.
          Match.orElse(() =>
            Option.match(Option.fromNullishOr(row?.stored_run), {
              onNone: () => GoalTaskDelivery.Stalled(),
              onSome: () => GoalTaskDelivery.Again(),
            }),
          ),
        );
        const mark = (value: "first" | "again") =>
          Effect.flatMap(
            now,
            (at) => sql`UPDATE goal_task_attempts
                SET delivery = ${value}, delivery_run_id = NULL, updated_at = ${at}
                WHERE goal_instance_id = ${key.goalInstanceId} AND goal_task_id = ${key.goalTaskId}
                  AND attempt_no = ${key.attemptNo}`,
          );
        yield* GoalTaskDelivery.$match(delivery, {
          First: () => mark("first"),
          Again: () => mark("again"),
          Stalled: () => Effect.void,
        });
        return delivery;
      }).pipe(sql.withTransaction, Effect.mapError(failed("attempt"))),

    /**
     * The Goal's Goal tasks whose latest attempt found the work it was to start on not there
     * (`DependenciesUnmet`): starting one again before its dependencies are done would end the same.
     */
    dependenciesUnmet: (goalInstanceId: string) =>
      sql`SELECT attempt.goal_task_id AS "goalTaskId" FROM goal_task_attempts attempt
          WHERE attempt.goal_instance_id = ${goalInstanceId}
            AND attempt.result_json ->> '$.type' = 'DependenciesUnmet'
            AND attempt.attempt_no = (SELECT max(latest.attempt_no) FROM goal_task_attempts latest
              WHERE latest.goal_instance_id = attempt.goal_instance_id
                AND latest.goal_task_id = attempt.goal_task_id)`.pipe(
        rows(Schema.Struct({ goalTaskId: Schema.String })),
        Effect.mapBoth({
          onSuccess: (found) =>
            HashSet.fromIterable(Iterable.map(found, (attempt) => attempt.goalTaskId)),
          onFailure: failed("attempt"),
        }),
      ),

    /**
     * The agent run the Goal task's latest delivery in `generation` started, or else its latest
     * delivery's, with the attempt it belongs to and the generation it ran in (null for a run
     * registered before generations were kept). A Goal task a person reopened for an earlier agent goes
     * back to that agent's generation, whose runs are older than the latest.
     */
    lastRun: (goalInstanceId: string, goalTaskId: string, generation: number) =>
      sql`SELECT run_id AS "subagentRunId", attempt_no AS "attemptNo", generation FROM goal_task_runs
          WHERE goal_instance_id = ${goalInstanceId} AND goal_task_id = ${goalTaskId}
          ORDER BY coalesce(generation = ${generation}, 0) DESC, created_at DESC, rowid DESC
          LIMIT 1`.pipe(
        rows(GoalTaskExecutionRow),
        Effect.mapBoth({
          onSuccess: (found) => Option.fromUndefinedOr(found[0]),
          onFailure: failed("run"),
        }),
      ),

    /** Records that Goal orchestration did an answered decision's follow-up. */
    markDecisionApplied: Effect.fn("GoalTaskAttempts.markDecisionApplied")(function* (request: {
      readonly requestId: string;
      readonly goalInstanceId: string;
      readonly goalTaskId: string;
    }) {
      const at = yield* now;
      yield* sql`INSERT OR IGNORE INTO applied_developer_decisions
          (request_id, goal_instance_id, goal_task_id, created_at)
          VALUES (${request.requestId}, ${request.goalInstanceId}, ${request.goalTaskId}, ${at})`.pipe(
        Effect.mapError(failed("decision")),
      );
    }),

    progress,

    /**
     * Every Goal task's progress of a Goal instance in one read, by Goal task id; a Goal task with none stored is
     * fresh. A board's look reads them all.
     */
    progressByGoalTask: (goalInstanceId: string) =>
      sql`SELECT goal_task_id AS "goalTaskId", ${progressObject} AS progress FROM goal_tasks
          WHERE goal_instance_id = ${goalInstanceId}`.pipe(
        rows(Schema.Struct({ goalTaskId: Schema.String, progress: StoredProgress })),
        Effect.mapBoth({
          onSuccess: (found) => {
            const stored = HashMap.fromIterable(
              Iterable.map(found, (goalTask): readonly [string, GoalTaskProgress] => [
                goalTask.goalTaskId,
                goalTask.progress,
              ]),
            );
            return (goalTaskId: string) =>
              Option.getOrElse(HashMap.get(stored, goalTaskId), () => freshProgress);
          },
          onFailure: failed("goal_task"),
        }),
      ),

    /** Saves a Goal task's progress position from the stored one. */
    updateProgress: Effect.fn("GoalTaskAttempts.updateProgress")(function* (
      goalInstanceId: string,
      goalTaskId: string,
      change: (current: GoalTaskProgress) => GoalTaskProgress,
    ) {
      const next = change(yield* progress(goalInstanceId, goalTaskId));
      const notes = yield* encodeNotes(next.notes).pipe(Effect.mapError(unencoded("goal_task")));
      const reason = yield* encodeReason(next.reason).pipe(Effect.mapError(unencoded("goal_task")));
      yield* sql`INSERT INTO goal_tasks
          (goal_instance_id, goal_task_id, failure_streak, replans, generation, not_before, reason,
           conflict_rounds, notes_json, commit_sha)
          VALUES (${goalInstanceId}, ${goalTaskId}, ${next.failureStreak}, ${next.replans},
            ${next.generation}, ${next.notBefore}, ${reason}, ${next.conflictRounds}, ${notes},
            ${next.commitSha})
          ON CONFLICT(goal_instance_id, goal_task_id) DO UPDATE SET
            failure_streak = excluded.failure_streak, replans = excluded.replans,
            generation = excluded.generation, not_before = excluded.not_before,
            reason = excluded.reason, conflict_rounds = excluded.conflict_rounds,
            notes_json = excluded.notes_json, commit_sha = excluded.commit_sha`.pipe(
        Effect.mapError(failed("goal_task")),
      );
      return next;
    }),

    /**
     * Hands a requeued attempt back to Goal orchestration once its new result is recorded. A person
     * put it back, so its deliveries start again from the first.
     */
    reopen: Effect.fn("GoalTaskAttempts.reopen")(function* (key: GoalTaskAttemptKey) {
      const at = yield* now;
      yield* sql`UPDATE goal_task_attempts SET handled = 0, result_json = NULL,
          delivery = NULL, delivery_run_id = NULL, updated_at = ${at}
          WHERE goal_instance_id = ${key.goalInstanceId} AND goal_task_id = ${key.goalTaskId}
            AND attempt_no = ${key.attemptNo}`.pipe(Effect.mapError(failed("attempt")));
    }),

    /** How many user changes to executing Goal tasks wait for the planner in a session. */
    pendingChangeRequests: (sessionId: string) =>
      sql`SELECT COUNT(*) AS value FROM board_change_requests
          WHERE session_id = ${sessionId} AND status = 'pending'`.pipe(
        rows(NumberRow),
        Effect.mapBoth({
          onSuccess: (found) => found[0]?.value ?? 0,
          onFailure: failed("change_request"),
        }),
      ),

    /** A user's pending change to an executing Goal task, by id within its session. */
    changeRequest: (sessionId: string, requestId: number) =>
      sql`SELECT id, goal_task_id, change_json, status FROM board_change_requests
          WHERE session_id = ${sessionId} AND id = ${requestId}`.pipe(
        rows(ChangeRequestRow),
        Effect.mapBoth({
          onSuccess: (found) => Option.fromUndefinedOr(found[0]),
          onFailure: failed("change_request"),
        }),
      ),

    /** Resolves a pending change request; one already resolved stays as it was. */
    resolveChangeRequest: Effect.fn("GoalTaskAttempts.resolveChangeRequest")(function* (
      requestId: number,
      resolution: {
        readonly status: "applied" | "reassigned" | "rejected";
        readonly reason: string | null;
      },
    ) {
      const at = DateTime.formatIso(yield* DateTime.now);
      const resolved = yield* sql`UPDATE board_change_requests
          SET status = ${resolution.status}, reason = ${resolution.reason}, resolved_at = ${at}
          WHERE id = ${requestId} AND status = 'pending' RETURNING id`.pipe(
        Effect.mapError(failed("change_request")),
      );
      return resolved.length > 0;
    }),

    /** Names the queue item that carries an attempt; its workflow does before offering it. */
    recordQueueItem: (attempt: GoalTaskAttemptKey, itemId: string) =>
      sql`UPDATE goal_task_attempts SET queue_item_id = ${itemId}
          WHERE goal_instance_id = ${attempt.goalInstanceId} AND goal_task_id = ${attempt.goalTaskId}
            AND attempt_no = ${attempt.attemptNo}`.pipe(
        Effect.asVoid,
        Effect.mapError(failed("attempt")),
      ),

    /** The Goal's dead-lettered items of a queue, oldest first. */
    deadLetteredOfGoal: (
      queueName: string,
      goalInstanceId: string,
    ): Effect.Effect<ReadonlyArray<DeadLetteredAttempt>, BoardStorageFailed> =>
      deadLettered(queueName, [sql`a.goal_instance_id = ${goalInstanceId}`]),

    /** The Goal task's newest dead-lettered item of a queue; none when it has none. */
    lastDeadLetteredOfGoalTask: (queueName: string, goalInstanceId: string, goalTaskId: string) =>
      Effect.map(
        deadLettered(queueName, [
          sql`a.goal_instance_id = ${goalInstanceId}`,
          sql`a.goal_task_id = ${goalTaskId}`,
        ]),
        (found): Option.Option<DeadLetteredAttempt> => EffectArray.last(found),
      ),
  };
});

/** Board execution records. Owner process only. */
export class GoalTaskAttempts extends Context.Service<
  GoalTaskAttempts,
  Effect.Success<typeof make>
>()("memory-agent/goal-board/goal-task-attempts/GoalTaskAttempts") {
  static readonly layer = Layer.effect(GoalTaskAttempts, make).pipe(
    Layer.provide(NodeCrypto.layer),
  );
}
