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
import { boardCallWrites } from "../sessions/orchestrator-notifications.ts";
import type { KanbanAttentionReason } from "./attention.ts";
import { UserChange, UserChangeRequestStatus } from "../workflow/board-edit.ts";
import { CardStatus } from "../workflow/card.ts";
import { CardFailure, CardHoldReason, CardYieldReason } from "./failures.ts";
import { AssignmentHold, KanbanMode } from "./contracts.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

export { AssignmentHold, KanbanMode } from "./contracts.ts";

/**
 * Durable kanban execution records on the owner connection: which Goal instances run as a board,
 * each card attempt (one DurableQueue item) and its outcome, the agent runs a delivery started, and
 * the failure ladder of each card (docs/kanban-orchestration.md "큐", "오케스트레이터 루프").
 */

/** What a card attempt ended with. The queue handler records it; the orchestrator takes it up. */
export const CardAttemptOutcome = JsonTaggedUnion({
  /** The agent finished; its work is committed to the card branch when there was any. */
  Completed: {
    report: Schema.String,
    commit: Schema.NullOr(Schema.String),
  },
  /** The agent or the card's worktree failed. */
  Failed: { failure: CardFailure },
  /** The session moved to another Goal instance before the item ran; nothing ran. */
  Superseded: {},
  /** The card left in_progress, or the orchestrator stopped the attempt. */
  Stopped: { cardStatus: Schema.NullOr(CardStatus) },
  /** The agent stopped the card with yield_card; no failure penalty and nothing committed. */
  Yielded: { reason: CardYieldReason },
  /**
   * The card was to start on the work of predecessors still in verify, and that work is not there
   * to start on: it conflicts, or a predecessor went back to work. No agent ran.
   */
  DependenciesUnmet: {},
});
export type CardAttemptOutcome = typeof CardAttemptOutcome.Type;

export interface KanbanGoal {
  readonly goalInstanceId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  /** `sequential` when the project cannot have worktrees: one card at a time in the project. */
  readonly mode: KanbanMode;
  /** The Goal version the board was last classified against. */
  readonly goalVersion: number;
  readonly hold: AssignmentHold | null;
  readonly planner: PlannerRounds;
  readonly active: boolean;
}

/**
 * Where a board's planner stands. `rounds` is how many times in a row the board woke it for work
 * (an open outcome, a replan, a failed Goal check, a regression) while no new outcome was met, and
 * `met` how many were met then. `situation` is what the loop last looked at, or null before its
 * first look and after the user spoke: the loop calls the planner once per situation.
 */
export interface PlannerRounds {
  readonly rounds: number;
  readonly met: number;
  readonly situation: string | null;
}

/** How many times in a row the board wakes its planner without a newly met outcome. */
const maxPlannerRounds = 3;

/**
 * Whether the board stopped waking its planner: it woke it `maxPlannerRounds` times and no new
 * outcome was met. A user statement in the conversation counts again from zero.
 */
export const plannerStalled = (planner: PlannerRounds) => planner.rounds > maxPlannerRounds;

export interface CardAttemptKey {
  readonly goalInstanceId: string;
  readonly cardId: string;
  readonly attemptNo: number;
}

export interface CardAttempt extends CardAttemptKey {
  readonly sessionId: string;
  readonly goalVersion: number;
  readonly planVersion: number;
  readonly outcome: CardAttemptOutcome | null;
  readonly handled: boolean;
}

/**
 * How a card delivery that starts now follows the attempt's earlier one (decisions.md "끊긴 실행은
 * 사람에게 묻지 않고 이어 간다"). Not a count: only whether the attempt was delivered before and
 * whether that delivery left a run of its agent.
 */
export type CardDelivery = Data.TaggedEnum<{
  /** The attempt's first delivery. */
  First: {};
  /** A delivery after the first one was cut off, or after a delivery again that left a run. */
  Again: {};
  /** A delivery again was cut off before it left a run of its agent: it got nowhere. */
  Stalled: {};
}>;
export const CardDelivery = Data.taggedEnum<CardDelivery>();

/** Where a card stands on its failure ladder and how its agent conversation is named. */
export interface CardLadder {
  readonly failureStreak: number;
  readonly replans: number;
  readonly generation: number;
  /** Clock milliseconds before which the card is not assigned again. */
  readonly notBefore: number | null;
  readonly reason: CardHoldReason | null;
  /** The Goal branch commit the card's work landed as; null before it integrates. */
  readonly commitSha: string | null;
  /**
   * Goal branch conflicts the card was sent to resolve in its worktree since it last joined the
   * Goal branch or a person answered about one.
   */
  readonly conflictRounds: number;
  /** Changes applied to the card that its next attempt is told about. */
  readonly notes: readonly string[];
}

/** A card attempt whose queue item the queue dead-lettered. */
export interface DeadLetteredAttempt extends CardAttemptKey {
  readonly itemId: string;
}

export const KanbanStorageReason = JsonTaggedUnion({
  /** The database or a stored row failed; `cause` has the SQL or decode error. */
  Storage: {},
  /** A value the owner made did not encode for storage. */
  Encode: {},
  /** A record the owner just stored or read is not there. */
  Missing: {},
});
export type KanbanStorageReason = typeof KanbanStorageReason.Type;

export class KanbanStorageFailed extends Schema.TaggedError<
  KanbanStorageFailed,
  { readonly brand: unique symbol }
>()("KanbanStorageFailed", {
  operation: Schema.Literals([
    "goal",
    "attempt",
    "run",
    "card",
    "dead_letters",
    "change_request",
    "decision",
  ]),
  reason: KanbanStorageReason,
  cause: Schema.optional(Schema.Defect()),
}) {}

const GoalRow = Schema.Struct({
  goal_instance_id: Schema.String,
  session_id: Schema.String,
  project_id: Schema.String,
  project_root: Schema.String,
  mode: KanbanMode,
  goal_version: Schema.Int,
  hold_json: Schema.NullOr(Schema.fromJsonString(AssignmentHold)),
  planner_rounds: Schema.Int,
  planner_met: Schema.Int,
  planner_situation: Schema.NullOr(Schema.String),
  status: Schema.Literals(["active", "stopped"]),
});
const StoredAttempt = Schema.Struct({
  goalInstanceId: Schema.String,
  cardId: Schema.String,
  attemptNo: Schema.Int,
  sessionId: Schema.String,
  goalVersion: Schema.Int,
  planVersion: Schema.Int,
  outcome: Schema.NullOr(Schema.fromJsonString(CardAttemptOutcome)),
  handled: Schema.BooleanFromBit,
});
const StoredLadder = Schema.fromJsonString(
  Schema.Struct({
    failureStreak: Schema.Int,
    replans: Schema.Int,
    generation: Schema.Int,
    notBefore: Schema.NullOr(Schema.Finite),
    reason: Schema.NullOr(CardHoldReason),
    commitSha: Schema.NullOr(Schema.String),
    conflictRounds: Schema.Int,
    notes: Schema.Array(Schema.String),
  }),
);
const NumberRow = Schema.Struct({ value: Schema.NullOr(Schema.Finite) });
const CardRun = Schema.Struct({
  runId: Schema.String,
  attemptNo: Schema.Int,
  generation: Schema.NullOr(Schema.Int),
});
const DeliveryRow = Schema.Struct({
  delivery: Schema.NullOr(Schema.Literals(["first", "again"])),
  stored_run: Schema.NullOr(Schema.String),
});
const ChangeRequestRow = Schema.Struct({
  id: Schema.Int,
  card_id: Schema.String,
  change_json: Schema.fromJsonString(UserChange),
  status: UserChangeRequestStatus,
});
const DeadRow = Schema.Struct({
  itemId: Schema.String,
  goalInstanceId: Schema.String,
  cardId: Schema.String,
  attemptNo: Schema.Int,
});
const ProjectRootRow = Schema.Struct({ projectRoot: Schema.String });
const encodeOutcome = Schema.encodeEffect(Schema.fromJsonString(CardAttemptOutcome));
const encodeHold = Schema.encodeEffect(Schema.fromJsonString(AssignmentHold));
const encodeNotes = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeReason = Schema.encodeEffect(Schema.NullOr(Schema.fromJsonString(CardHoldReason)));

const toGoal = (row: typeof GoalRow.Type): KanbanGoal => ({
  goalInstanceId: row.goal_instance_id,
  sessionId: row.session_id,
  projectId: row.project_id,
  projectRoot: row.project_root,
  mode: row.mode,
  goalVersion: row.goal_version,
  hold: row.hold_json,
  planner: { rounds: row.planner_rounds, met: row.planner_met, situation: row.planner_situation },
  active: row.status === "active",
});
const freshLadder: CardLadder = {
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
  const boardCalls = boardCallWrites(sql);
  const now = Clock.currentTimeMillis;
  // Goal instances with a newly recorded outcome, for whoever waits on them in this process.
  const recorded = yield* PubSub.unbounded<string>();
  const failed =
    (operation: KanbanStorageFailed["operation"]) =>
    (cause: SqlError.SqlError | Schema.SchemaError) =>
      KanbanStorageFailed.make({
        operation,
        reason: KanbanStorageReason.cases.Storage.make({}),
        cause,
      });
  const unencoded = (operation: KanbanStorageFailed["operation"]) => (cause: Schema.SchemaError) =>
    KanbanStorageFailed.make({
      operation,
      reason: KanbanStorageReason.cases.Encode.make({}),
      cause,
    });
  const rows =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
    <A, E, R>(query: Effect.Effect<ReadonlyArray<A>, E, R>) =>
      Effect.flatMap(query, Schema.decodeUnknownEffect(Schema.Array(schema)));

  /** Boards `k` with their Goal instance's session and its project. */
  const boards = sql`SELECT k.*, g.session_id, s.project_id FROM kanban_goals k
    JOIN workflow_goal_instances g ON g.goal_instance_id = k.goal_instance_id
    JOIN sessions s ON s.id = g.session_id`;
  /** Attempts `attempt` with their Goal instance's session. */
  const attempts = sql`SELECT attempt.goal_instance_id AS "goalInstanceId",
      attempt.card_id AS "cardId", attempt.attempt_no AS "attemptNo", goal.session_id AS "sessionId",
      attempt.goal_version AS "goalVersion", attempt.plan_version AS "planVersion",
      attempt.outcome_json AS outcome, attempt.handled
    FROM kanban_card_attempts attempt
    JOIN workflow_goal_instances goal ON goal.goal_instance_id = attempt.goal_instance_id`;
  /** A `kanban_cards` row's ladder as one JSON object. */
  const ladderObject = sql`json_object('failureStreak', failure_streak, 'replans', replans,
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
    sql`SELECT q.id AS "itemId", a.goal_instance_id AS "goalInstanceId", a.card_id AS "cardId",
          a.attempt_no AS "attemptNo"
        FROM persisted_queue_items q JOIN kanban_card_attempts a ON a.queue_item_id = q.id
        WHERE ${sql.and([sql`q.queue_name = ${queueName}`, sql`q.state = 'failed'`, ...conditions])}
        ORDER BY q.updated_at, q.sequence`.pipe(
      rows(DeadRow),
      Effect.mapError(failed("dead_letters")),
    );

  const attempt = (key: CardAttemptKey) =>
    sql`${attempts} WHERE attempt.goal_instance_id = ${key.goalInstanceId}
        AND attempt.card_id = ${key.cardId} AND attempt.attempt_no = ${key.attemptNo}`.pipe(
      rows(StoredAttempt),
      Effect.mapBoth({
        onSuccess: (found): Option.Option<CardAttempt> => Option.fromUndefinedOr(found[0]),
        onFailure: failed("attempt"),
      }),
    );

  const ladder = (goalInstanceId: string, cardId: string) =>
    sql`SELECT ${ladderObject} AS ladder FROM kanban_cards
        WHERE goal_instance_id = ${goalInstanceId} AND card_id = ${cardId}`.pipe(
      rows(Schema.Struct({ ladder: StoredLadder })),
      Effect.mapBoth({
        onSuccess: (found): CardLadder =>
          Option.match(Option.fromUndefinedOr(found[0]), {
            onNone: () => freshLadder,
            onSome: (stored) => stored.ladder,
          }),
        onFailure: failed("card"),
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
    registerGoal: Effect.fn("CardAttempts.registerGoal")(function* (
      goal: Omit<KanbanGoal, "hold" | "planner" | "active" | "sessionId" | "projectId">,
    ) {
      const at = yield* now;
      yield* sql`INSERT INTO kanban_goals
          (goal_instance_id, project_root, mode, goal_version, hold_json, status, created_at,
           updated_at)
          VALUES (${goal.goalInstanceId}, ${goal.projectRoot}, ${goal.mode}, ${goal.goalVersion},
            NULL, 'active', ${at}, ${at})
          ON CONFLICT(goal_instance_id) DO UPDATE SET status = 'active', updated_at = ${at}`.pipe(
        Effect.mapError(failed("goal")),
      );
    }),

    stopGoal: (goalInstanceId: string) =>
      Effect.flatMap(now, (at) =>
        sql`UPDATE kanban_goals SET status = 'stopped', updated_at = ${at}
            WHERE goal_instance_id = ${goalInstanceId}`.pipe(Effect.mapError(failed("goal"))),
      ),

    /** Holds or releases new assignments, and records the Goal version cards now follow. */
    setHold: Effect.fn("CardAttempts.setHold")(function* (
      goalInstanceId: string,
      hold: AssignmentHold | null,
      goalVersion: number,
    ) {
      const at = yield* now;
      const json =
        hold === null ? null : yield* encodeHold(hold).pipe(Effect.mapError(unencoded("goal")));
      yield* sql`UPDATE kanban_goals SET hold_json = ${json}, goal_version = ${goalVersion},
            updated_at = ${at} WHERE goal_instance_id = ${goalInstanceId}`.pipe(
        Effect.mapError(failed("goal")),
      );
    }),

    /**
     * Records where the Goal's planner stands. `call` is given when the situation the loop looked
     * at changed: the board's calls of the Goal that still wait are dropped, and the reasons in
     * `call`, when there are any, wait as the new call. Both are stored together.
     */
    recordPlanner: (
      goal: Pick<KanbanGoal, "goalInstanceId" | "sessionId">,
      planner: PlannerRounds,
      call: Option.Option<ReadonlyArray<KanbanAttentionReason>>,
    ) =>
      Effect.gen(function* () {
        const at = yield* now;
        yield* sql`UPDATE kanban_goals SET planner_rounds = ${planner.rounds},
            planner_met = ${planner.met}, planner_situation = ${planner.situation},
            updated_at = ${at}
            WHERE goal_instance_id = ${goal.goalInstanceId}`;
        yield* Option.match(call, {
          onNone: () => Effect.void,
          onSome: (reasons) =>
            Effect.flatMap(crypto.uuidV7(), (id) =>
              boardCalls.replace({
                id,
                sessionId: goal.sessionId,
                call: { _tag: "BoardCall", goalInstanceId: goal.goalInstanceId, reasons },
              }),
            ),
        });
      }).pipe(sql.withTransaction, Effect.mapError(failed("goal"))),

    /** The next attempt number of a card, from what is stored. */
    nextAttemptNo: (goalInstanceId: string, cardId: string) =>
      sql`SELECT MAX(attempt_no) AS value FROM kanban_card_attempts
          WHERE goal_instance_id = ${goalInstanceId} AND card_id = ${cardId}`.pipe(
        rows(NumberRow),
        Effect.mapBoth({
          onSuccess: (found) => (found[0]?.value ?? 0) + 1,
          onFailure: failed("attempt"),
        }),
      ),

    /** Stores an attempt before its queue item is offered; offering the same key again is a no-op. */
    open: Effect.fn("CardAttempts.open")(function* (
      attempt: Omit<CardAttempt, "outcome" | "handled" | "sessionId">,
    ) {
      const at = yield* now;
      yield* sql`INSERT OR IGNORE INTO kanban_card_attempts
          (goal_instance_id, card_id, attempt_no, goal_version, plan_version, outcome_json,
           handled, created_at, updated_at)
          VALUES (${attempt.goalInstanceId}, ${attempt.cardId}, ${attempt.attemptNo},
            ${attempt.goalVersion}, ${attempt.planVersion}, NULL, 0, ${at}, ${at})`.pipe(
        Effect.mapError(failed("attempt")),
      );
    }),

    attempt,

    /** Signals each time an outcome of the Goal instance is recorded in this process. */
    recordedOutcomes: (goalInstanceId: string) =>
      Stream.fromPubSub(recorded).pipe(
        Stream.filter((goal) => goal === goalInstanceId),
        Stream.map(() => undefined),
      ),

    /** Attempts the orchestrator has not taken up yet: running ones and finished ones. */
    pending: (goalInstanceId: string) =>
      sql`${attempts} WHERE attempt.goal_instance_id = ${goalInstanceId}
          AND attempt.handled = 0 ORDER BY attempt.created_at, attempt.card_id`.pipe(
        rows(StoredAttempt),
        Effect.mapBoth({
          onSuccess: (found): ReadonlyArray<CardAttempt> => found,
          onFailure: failed("attempt"),
        }),
      ),

    /** Offered attempts without a recorded outcome, per active Goal: the slots each one holds. */
    outstanding: sql`SELECT a.goal_instance_id, COUNT(*) AS value FROM kanban_card_attempts a
        JOIN kanban_goals g ON g.goal_instance_id = a.goal_instance_id
        WHERE g.status = 'active' AND a.outcome_json IS NULL
        GROUP BY a.goal_instance_id`.pipe(
      rows(Schema.Struct({ goal_instance_id: Schema.String, value: Schema.Int })),
      Effect.mapBoth({
        onSuccess: (found): HashMap.HashMap<string, number> =>
          HashMap.fromIterable(Iterable.map(found, (row) => [row.goal_instance_id, row.value])),
        onFailure: failed("attempt"),
      }),
    ),

    /** The handler's record of how an attempt ended. The first record stays. */
    recordOutcome: Effect.fn("CardAttempts.recordOutcome")(function* (
      key: CardAttemptKey,
      outcome: CardAttemptOutcome,
    ) {
      const at = yield* now;
      const json = yield* encodeOutcome(outcome).pipe(Effect.mapError(unencoded("attempt")));
      yield* sql`UPDATE kanban_card_attempts SET outcome_json = ${json}, updated_at = ${at}
          WHERE goal_instance_id = ${key.goalInstanceId} AND card_id = ${key.cardId}
            AND attempt_no = ${key.attemptNo} AND outcome_json IS NULL`.pipe(
        Effect.mapError(failed("attempt")),
      );
      yield* PubSub.publish(recorded, key.goalInstanceId);
    }),

    markHandled: (key: CardAttemptKey) =>
      Effect.flatMap(now, (at) =>
        sql`UPDATE kanban_card_attempts SET handled = 1, updated_at = ${at}
            WHERE goal_instance_id = ${key.goalInstanceId} AND card_id = ${key.cardId}
              AND attempt_no = ${key.attemptNo}`.pipe(Effect.mapError(failed("attempt"))),
      ),

    /**
     * Names an agent run a delivery started, before the agent can do anything, with the
     * generation of the agent conversation it runs in. The run tells its agent the attempt's
     * `notes`, so they leave the card with it: an attempt that ends before any agent ran loses
     * none. Notes added to the card since the attempt was offered stay.
     */
    registerRun: Effect.fn("CardAttempts.registerRun")(function* (
      key: CardAttemptKey,
      generation: number,
      run: { readonly runId: string; readonly traceAttemptId: string | null },
      notes: readonly string[],
    ) {
      const at = yield* now;
      const told = yield* encodeNotes(notes).pipe(Effect.mapError(unencoded("run")));
      yield* Effect.gen(function* () {
        yield* sql`INSERT OR IGNORE INTO kanban_card_runs
            (run_id, goal_instance_id, card_id, attempt_no, generation, trace_attempt_id,
              created_at)
            VALUES (${run.runId}, ${key.goalInstanceId}, ${key.cardId}, ${key.attemptNo},
              ${generation}, ${run.traceAttemptId}, ${at})`;
        // The delivery's own run, so the next delivery of the attempt sees whether it left one.
        yield* sql`UPDATE kanban_card_attempts SET delivery_run_id = ${run.runId}, updated_at = ${at}
            WHERE goal_instance_id = ${key.goalInstanceId} AND card_id = ${key.cardId}
              AND attempt_no = ${key.attemptNo}`;
        // Only while the card still begins with them: an attempt's second run finds them gone.
        yield* sql`UPDATE kanban_cards SET notes_json = (
              SELECT json_group_array(kept.value ORDER BY kept.key) FROM json_each(notes_json) kept
              WHERE kept.key >= json_array_length(${told}))
            WHERE goal_instance_id = ${key.goalInstanceId} AND card_id = ${key.cardId}
              AND NOT EXISTS (
                SELECT 1 FROM json_each(${told}) told
                LEFT JOIN json_each(kanban_cards.notes_json) kept ON kept.key = told.key
                WHERE kept.value IS NOT told.value)`;
      }).pipe(sql.withTransaction, Effect.mapError(failed("run")));
    }),

    /**
     * Records the delivery of an attempt that starts now and tells how it follows the attempt's
     * earlier delivery. An item is delivered again after a crash, a failure to record its outcome
     * or a storage failure, and each is told apart the same way. A delivery again that registered
     * no run, or a run with no `chat_runs` row, left no run of its agent: one cut between
     * registering its run and the run being recorded got nowhere either. A stalled delivery writes
     * nothing; it ends the attempt without running the agent.
     */
    startDelivery: (key: CardAttemptKey) =>
      Effect.gen(function* () {
        const found = yield* sql`SELECT a.delivery, r.run_id AS stored_run
            FROM kanban_card_attempts a LEFT JOIN chat_runs r ON r.run_id = a.delivery_run_id
            WHERE a.goal_instance_id = ${key.goalInstanceId} AND a.card_id = ${key.cardId}
              AND a.attempt_no = ${key.attemptNo}`.pipe(rows(DeliveryRow));
        const row = found[0];
        const delivery = Match.value(row?.delivery ?? null).pipe(
          Match.when(Match.null, () => CardDelivery.First()),
          Match.when("first", () => CardDelivery.Again()),
          // After a delivery again, the next one goes on only when that one left a run.
          Match.orElse(() =>
            Option.match(Option.fromNullishOr(row?.stored_run), {
              onNone: () => CardDelivery.Stalled(),
              onSome: () => CardDelivery.Again(),
            }),
          ),
        );
        const mark = (value: "first" | "again") =>
          Effect.flatMap(
            now,
            (at) => sql`UPDATE kanban_card_attempts
                SET delivery = ${value}, delivery_run_id = NULL, updated_at = ${at}
                WHERE goal_instance_id = ${key.goalInstanceId} AND card_id = ${key.cardId}
                  AND attempt_no = ${key.attemptNo}`,
          );
        yield* CardDelivery.$match(delivery, {
          First: () => mark("first"),
          Again: () => mark("again"),
          Stalled: () => Effect.void,
        });
        return delivery;
      }).pipe(sql.withTransaction, Effect.mapError(failed("attempt"))),

    /**
     * The Goal's cards whose latest attempt found the work it was to start on not there
     * (`DependenciesUnmet`): starting one again before its dependencies are done would end the same.
     */
    dependenciesUnmet: (goalInstanceId: string) =>
      sql`SELECT attempt.card_id AS "cardId" FROM kanban_card_attempts attempt
          WHERE attempt.goal_instance_id = ${goalInstanceId}
            AND attempt.outcome_json ->> '$.type' = 'DependenciesUnmet'
            AND attempt.attempt_no = (SELECT max(latest.attempt_no) FROM kanban_card_attempts latest
              WHERE latest.goal_instance_id = attempt.goal_instance_id
                AND latest.card_id = attempt.card_id)`.pipe(
        rows(Schema.Struct({ cardId: Schema.String })),
        Effect.mapBoth({
          onSuccess: (found) =>
            HashSet.fromIterable(Iterable.map(found, (attempt) => attempt.cardId)),
          onFailure: failed("attempt"),
        }),
      ),

    /** Whether the card ran before, so a new attempt continues instead of starting over. */
    hasRuns: (goalInstanceId: string, cardId: string) =>
      sql`SELECT COUNT(*) AS value FROM kanban_card_runs
          WHERE goal_instance_id = ${goalInstanceId} AND card_id = ${cardId}`.pipe(
        rows(NumberRow),
        Effect.mapBoth({
          onSuccess: (found) => (found[0]?.value ?? 0) > 0,
          onFailure: failed("run"),
        }),
      ),

    /**
     * The agent run the card's latest delivery in `generation` started, or else its latest
     * delivery's, with the attempt it belongs to and the generation it ran in (null for a run
     * registered before generations were kept). A card a person reopened for an earlier agent goes
     * back to that agent's generation, whose runs are older than the latest.
     */
    lastRun: (goalInstanceId: string, cardId: string, generation: number) =>
      sql`SELECT run_id AS "runId", attempt_no AS "attemptNo", generation FROM kanban_card_runs
          WHERE goal_instance_id = ${goalInstanceId} AND card_id = ${cardId}
          ORDER BY coalesce(generation = ${generation}, 0) DESC, created_at DESC, rowid DESC
          LIMIT 1`.pipe(
        rows(CardRun),
        Effect.mapBoth({
          onSuccess: (found) => Option.fromUndefinedOr(found[0]),
          onFailure: failed("run"),
        }),
      ),

    /** Records that the loop did an answered decision's follow-up. */
    markDecisionFollowed: Effect.fn("CardAttempts.markDecisionFollowed")(function* (request: {
      readonly requestId: string;
      readonly goalInstanceId: string;
      readonly cardId: string;
    }) {
      const at = yield* now;
      yield* sql`INSERT OR IGNORE INTO kanban_decision_followups
          (request_id, goal_instance_id, card_id, created_at)
          VALUES (${request.requestId}, ${request.goalInstanceId}, ${request.cardId}, ${at})`.pipe(
        Effect.mapError(failed("decision")),
      );
    }),

    ladder,

    /**
     * Every card's ladder of a Goal instance in one read, by card id; a card with none stored is
     * fresh. A board's look reads them all.
     */
    ladders: (goalInstanceId: string) =>
      sql`SELECT card_id AS "cardId", ${ladderObject} AS ladder FROM kanban_cards
          WHERE goal_instance_id = ${goalInstanceId}`.pipe(
        rows(Schema.Struct({ cardId: Schema.String, ladder: StoredLadder })),
        Effect.mapBoth({
          onSuccess: (found) => {
            const stored = HashMap.fromIterable(
              Iterable.map(found, (card): readonly [string, CardLadder] => [
                card.cardId,
                card.ladder,
              ]),
            );
            return (cardId: string) =>
              Option.getOrElse(HashMap.get(stored, cardId), () => freshLadder);
          },
          onFailure: failed("card"),
        }),
      ),

    /** Saves a card's ladder position from the stored one. */
    updateLadder: Effect.fn("CardAttempts.updateLadder")(function* (
      goalInstanceId: string,
      cardId: string,
      change: (current: CardLadder) => CardLadder,
    ) {
      const next = change(yield* ladder(goalInstanceId, cardId));
      const notes = yield* encodeNotes(next.notes).pipe(Effect.mapError(unencoded("card")));
      const reason = yield* encodeReason(next.reason).pipe(Effect.mapError(unencoded("card")));
      yield* sql`INSERT INTO kanban_cards
          (goal_instance_id, card_id, failure_streak, replans, generation, not_before, reason,
           conflict_rounds, notes_json, commit_sha)
          VALUES (${goalInstanceId}, ${cardId}, ${next.failureStreak}, ${next.replans},
            ${next.generation}, ${next.notBefore}, ${reason}, ${next.conflictRounds}, ${notes},
            ${next.commitSha})
          ON CONFLICT(goal_instance_id, card_id) DO UPDATE SET
            failure_streak = excluded.failure_streak, replans = excluded.replans,
            generation = excluded.generation, not_before = excluded.not_before,
            reason = excluded.reason, conflict_rounds = excluded.conflict_rounds,
            notes_json = excluded.notes_json, commit_sha = excluded.commit_sha`.pipe(
        Effect.mapError(failed("card")),
      );
      return next;
    }),

    /**
     * Hands a requeued attempt back to the orchestrator once its new outcome is recorded. A person
     * put it back, so its deliveries start again from the first.
     */
    reopen: Effect.fn("CardAttempts.reopen")(function* (key: CardAttemptKey) {
      const at = yield* now;
      yield* sql`UPDATE kanban_card_attempts SET handled = 0, outcome_json = NULL,
          delivery = NULL, delivery_run_id = NULL, updated_at = ${at}
          WHERE goal_instance_id = ${key.goalInstanceId} AND card_id = ${key.cardId}
            AND attempt_no = ${key.attemptNo}`.pipe(Effect.mapError(failed("attempt")));
    }),

    /** How many user changes to executing cards wait for the orchestrator in a session. */
    pendingChangeRequests: (sessionId: string) =>
      sql`SELECT COUNT(*) AS value FROM board_change_requests
          WHERE session_id = ${sessionId} AND status = 'pending'`.pipe(
        rows(NumberRow),
        Effect.mapBoth({
          onSuccess: (found) => found[0]?.value ?? 0,
          onFailure: failed("change_request"),
        }),
      ),

    /** A user's pending change to an executing card, by id within its session. */
    changeRequest: (sessionId: string, requestId: number) =>
      sql`SELECT id, card_id, change_json, status FROM board_change_requests
          WHERE session_id = ${sessionId} AND id = ${requestId}`.pipe(
        rows(ChangeRequestRow),
        Effect.mapBoth({
          onSuccess: (found) => Option.fromUndefinedOr(found[0]),
          onFailure: failed("change_request"),
        }),
      ),

    /** Resolves a pending change request; one already resolved stays as it was. */
    resolveChangeRequest: Effect.fn("CardAttempts.resolveChangeRequest")(function* (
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
    recordQueueItem: (attempt: CardAttemptKey, itemId: string) =>
      sql`UPDATE kanban_card_attempts SET queue_item_id = ${itemId}
          WHERE goal_instance_id = ${attempt.goalInstanceId} AND card_id = ${attempt.cardId}
            AND attempt_no = ${attempt.attemptNo}`.pipe(
        Effect.asVoid,
        Effect.mapError(failed("attempt")),
      ),

    /** The Goal's dead-lettered items of a queue, oldest first. */
    deadLetteredOfGoal: (
      queueName: string,
      goalInstanceId: string,
    ): Effect.Effect<ReadonlyArray<DeadLetteredAttempt>, KanbanStorageFailed> =>
      deadLettered(queueName, [sql`a.goal_instance_id = ${goalInstanceId}`]),

    /** The card's newest dead-lettered item of a queue; none when it has none. */
    lastDeadLetteredOfCard: (queueName: string, goalInstanceId: string, cardId: string) =>
      Effect.map(
        deadLettered(queueName, [
          sql`a.goal_instance_id = ${goalInstanceId}`,
          sql`a.card_id = ${cardId}`,
        ]),
        (found): Option.Option<DeadLetteredAttempt> => EffectArray.last(found),
      ),
  };
});

/** Kanban execution records. Owner process only. */
export class CardAttempts extends Context.Service<CardAttempts, Effect.Success<typeof make>>()(
  "memory-agent/kanban/card-attempts/CardAttempts",
) {
  static readonly layer = Layer.effect(CardAttempts, make).pipe(Layer.provide(NodeCrypto.layer));
}
