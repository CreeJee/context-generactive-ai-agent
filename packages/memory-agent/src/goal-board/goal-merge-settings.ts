import {
  Array as EffectArray,
  Clock,
  Context,
  Effect,
  HashSet,
  Iterable,
  Layer,
  Option,
  Schema,
} from "effect";
import { SqlClient, type SqlError, type Statement } from "effect/sql";
import {
  GoalMergeState,
  GoalMergeSettingsRefusalReason,
  OtherGoalView,
  ProtectedBranches,
} from "./contracts.ts";

export { GoalMergeState };

/**
 * What the Goal Scheduler stores about Goals:
 * each Goal's target branch, the Goals it waits for, where its merge into the target
 * stands, and the branches a project never merges into on its own. Where a Goal stands among the
 * project's Goals is the priority tree's (`GoalExecutionOrder`); the row's old priority column is unused.
 */

/** Branches a project protects when the user has not chosen any. */
const defaultProtectedBranches = ["main", "staging"] as const;

/** How far a merge has taken the Goal's work, from the board to the target. */
const mergeProgress = GoalMergeState.match({
  ResolvingConflict: () => "open" as const,
  Verifying: () => "open" as const,
  VerifyFailed: () => "open" as const,
  WaitingWorktree: () => "open" as const,
  TargetMoving: () => "open" as const,
  AwaitingDecision: () => "open" as const,
  Stopped: () => "stopped" as const,
  PullRequestPending: () => "handed_off" as const,
  PullRequestUncertain: () => "handed_off" as const,
  PullRequestFailed: () => "handed_off" as const,
  PullRequestCreated: () => "delivered" as const,
  Merged: () => "released" as const,
  ManualMerge: () => "released" as const,
});

const mergeReached =
  (...reached: ReadonlyArray<ReturnType<typeof mergeProgress>>) =>
  (state: GoalMergeState | null) =>
    state !== null && reached.includes(mergeProgress(state));

/** A Goal that waits for this one may go on: its work is in the target, or a person took it. */
export const mergeReleases = mergeReached("released");

/**
 * The Goal's work left the board: it is in the target, a person merges it by hand, or a pull
 * request holds it. A Goal whose expected results are all met completes then.
 */
export const mergeDelivers = mergeReached("released", "delivered");

/** The merge took the Goal's work out of its hands, also by a pull request that may have failed. */
export const mergeHandedOff = mergeReached("released", "delivered", "handed_off");

/** A merge that is over: nothing more happens to it without a person. */
export const mergeCompleted = mergeReached("released", "delivered", "handed_off", "stopped");

export interface GoalMergeSettings {
  readonly goalInstanceId: string;
  readonly projectId: string;
  /** The user's destination for the Goal merge. Goal tasks always merge into their Goal branch. */
  readonly targetBranch: string | null;
  readonly upstreamPending: boolean;
  readonly merge: GoalMergeState | null;
  readonly verifiedHead: string | null;
  readonly verifiedSpecVersion?: string | null;
}

export class GoalMergeSettingsRefused extends Schema.TaggedError<
  GoalMergeSettingsRefused,
  { readonly brand: unique symbol }
>()("GoalMergeSettingsRefused", {
  reason: Schema.Literals([...GoalMergeSettingsRefusalReason.literals, "invalid_branch"]),
}) {}

export const GoalMergeSettingsStorageReason = Schema.TaggedUnion({
  /** The database or a stored row failed; `cause` has the SQL or decode error. */
  Storage: {},
  /** A value the owner made did not encode for storage. */
  Encode: {},
});
export type GoalMergeSettingsStorageReason = typeof GoalMergeSettingsStorageReason.Type;

export class GoalMergeSettingsStorageFailed extends Schema.TaggedError<
  GoalMergeSettingsStorageFailed,
  { readonly brand: unique symbol }
>()("GoalMergeSettingsStorageFailed", {
  reason: GoalMergeSettingsStorageReason,
  cause: Schema.Defect(),
}) {}

const MergeSettingsRow = Schema.Struct({
  goal_instance_id: Schema.String,
  project_id: Schema.String,
  target_branch: Schema.NullOr(Schema.String),
  upstream_pending: Schema.Literals([0, 1]),
  merge_json: Schema.NullOr(Schema.fromJsonString(GoalMergeState)),
  verified_head: Schema.NullOr(Schema.String),
  verified_spec_version: Schema.NullOr(Schema.String),
});
const DependencyMergeRow = Schema.Struct({
  goal_instance_id: Schema.String,
  depends_on: Schema.String,
  merge_json: Schema.NullOr(Schema.fromJsonString(GoalMergeState)),
});
const SpecRejectionsRow = Schema.Struct({ spec_rejections: Schema.Int });
/** The one row an aggregate query returns: Goal instance ids as a JSON array. */
const GoalIdsRow = Schema.Tuple([
  Schema.Struct({ value: Schema.fromJsonString(Schema.Array(Schema.String)) }),
]);
const DependencyCheckRow = Schema.Tuple([
  Schema.Struct({ found: Schema.Int, sameProject: Schema.Int, cycle: Schema.BooleanFromBit }),
]);
const GoalOptionsRow = Schema.Tuple([
  Schema.Struct({ value: Schema.fromJsonString(Schema.Array(OtherGoalView)) }),
]);
const encodeGoalIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const SettingsRow = Schema.Struct({
  protected_branches_json: Schema.fromJsonString(ProtectedBranches),
});
const encodeMerge = Schema.encodeEffect(Schema.fromJsonString(GoalMergeState));
const encodeBranches = Schema.encodeEffect(Schema.fromJsonString(ProtectedBranches));

const toMergeSettings = (row: typeof MergeSettingsRow.Type): GoalMergeSettings => ({
  goalInstanceId: row.goal_instance_id,
  projectId: row.project_id,
  targetBranch: row.target_branch,
  upstreamPending: row.upstream_pending === 1,
  merge: row.merge_json,
  verifiedHead: row.verified_head,
  verifiedSpecVersion: row.verified_spec_version,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = Clock.currentTimeMillis;
  const failed = (cause: SqlError.SqlError | Schema.SchemaError) =>
    GoalMergeSettingsStorageFailed.make({
      reason: GoalMergeSettingsStorageReason.cases.Storage.make({}),
      cause,
    });
  const unencoded = (cause: Schema.SchemaError) =>
    GoalMergeSettingsStorageFailed.make({
      reason: GoalMergeSettingsStorageReason.cases.Encode.make({}),
      cause,
    });
  const rows =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
    <A, E, R>(query: Effect.Effect<ReadonlyArray<A>, E, R>) =>
      Effect.flatMap(query, Schema.decodeUnknownEffect(Schema.Array(schema)));

  const mergeSettingsStore = <A>(query: Effect.Effect<ReadonlyArray<A>, SqlError.SqlError>) =>
    query.pipe(
      rows(MergeSettingsRow),
      Effect.mapBoth({
        onSuccess: (found) => found.map(toMergeSettings),
        onFailure: failed,
      }),
    );
  /** Schedules `s` with the project of their Goal instance's session, as `ss.project_id`. */
  const scheduled = sql`goal_merge_settings s
    JOIN goal_instances g ON g.goal_instance_id = s.goal_instance_id
    JOIN sessions ss ON ss.id = g.session_id`;
  const columns = sql`s.goal_instance_id, ss.project_id, s.target_branch, s.upstream_pending,
    s.merge_json, s.verified_head, s.verified_spec_version`;
  const get = (goalInstanceId: string) =>
    Effect.map(
      mergeSettingsStore(
        sql`SELECT ${columns} FROM ${scheduled} WHERE s.goal_instance_id = ${goalInstanceId}`,
      ),
      (found) => Option.fromUndefinedOr(found[0]),
    );
  const goalIds = <A>(query: Effect.Effect<ReadonlyArray<A>, SqlError.SqlError>) =>
    query.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(GoalIdsRow)),
      Effect.mapBoth({ onSuccess: ([row]) => row.value, onFailure: failed }),
    );
  /** Goals `d.goal_instance_id` waits for, in the order they were set. */
  const dependencyOrder = sql.literal(`d.created_at, d.depends_on`);
  /**
   * Dependencies `d` between scheduled Goals whose merge does not release the waiter yet, in the
   * order they were set. Each merge is decoded, so an unreadable one fails instead of holding.
   */
  const unreleased = (conditions: ReadonlyArray<Statement.Fragment>) =>
    sql`SELECT d.goal_instance_id, d.depends_on, s.merge_json FROM ${scheduled}
        JOIN goal_dependencies d ON d.depends_on = s.goal_instance_id
        WHERE ${sql.and([
          sql`d.goal_instance_id IN (SELECT s.goal_instance_id FROM ${scheduled})`,
          ...conditions,
        ])}
        ORDER BY ${dependencyOrder}`.pipe(
      rows(DependencyMergeRow),
      Effect.mapBoth({
        onSuccess: (found) => found.filter((row) => !mergeReleases(row.merge_json)),
        onFailure: failed,
      }),
    );
  const all = mergeSettingsStore(sql`SELECT ${columns} FROM ${scheduled} ORDER BY s.created_at`);
  /** Sets `change` on these Goals' mergeSettingsStore, stamped with the current time. */
  const updateEach = (goalInstanceIds: ReadonlyArray<string>, change: Statement.Fragment) =>
    Effect.flatMap(encodeGoalIds(goalInstanceIds).pipe(Effect.mapError(unencoded)), (json) =>
      touch(
        (at) => sql`UPDATE goal_merge_settings SET ${change}, updated_at = ${at}
            WHERE goal_instance_id IN (SELECT value FROM json_each(${json}))`,
      ),
    );
  /** One update stamped with the current time. */
  const touch = (update: (at: number) => Effect.Effect<unknown, SqlError.SqlError>) =>
    Effect.flatMap(now, (at) => update(at).pipe(Effect.mapError(failed), Effect.asVoid));

  return {
    /** Records a Goal when its board starts; a restarted board keeps what was recorded. */
    register: Effect.fn("GoalMergeSettingsStore.register")(function* (goal: {
      readonly goalInstanceId: string;
      readonly targetBranch: string | null;
    }) {
      const at = yield* now;
      yield* sql`INSERT OR IGNORE INTO goal_merge_settings
          (goal_instance_id, target_branch, upstream_pending, merge_json, verified_head,
           created_at, updated_at)
          VALUES (${goal.goalInstanceId}, ${goal.targetBranch}, 0, NULL, NULL, ${at}, ${at})`.pipe(
        Effect.mapError(failed),
      );
    }),

    get,

    /**
     * The project's other Goals this Goal may wait for, oldest first: each still its
     * conversation's current Goal, with the conversation's title and the Goal's statement.
     */
    otherGoalsOf: (goalInstanceId: string, projectId: string) =>
      sql`SELECT json_group_array(json_object(
          'goalInstanceId', s.goal_instance_id,
          'sessionId', g.session_id,
          'sessionTitle', ss.title,
          'statement', r.goal_json ->> '$.statement',
          'merge', json(s.merge_json)
        ) ORDER BY s.created_at) AS value
        FROM ${scheduled}
        JOIN goal_boards k ON k.goal_instance_id = s.goal_instance_id
        JOIN goal_identities identity ON identity.session_id = g.session_id
          AND identity.goal_instance_id = s.goal_instance_id
        LEFT JOIN session_goal_states w ON w.session_id = g.session_id
        LEFT JOIN goal_state_revisions r ON r.id = w.revision_id
        WHERE ss.project_id = ${projectId} AND s.goal_instance_id <> ${goalInstanceId}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(GoalOptionsRow)),
        Effect.mapBoth({ onSuccess: ([row]) => row.value, onFailure: failed }),
      ),

    /** The Goals this Goal waits for, in the order they were set. */
    dependenciesOf: (goalInstanceId: string) =>
      goalIds(
        sql`SELECT json_group_array(d.depends_on ORDER BY ${dependencyOrder}) AS value
          FROM goal_dependencies d WHERE d.goal_instance_id = ${goalInstanceId}`,
      ),

    /** The Goals this Goal waits for that have not merged yet. */
    unreleasedDependencies: (goalInstanceId: string) =>
      Effect.map(unreleased([sql`d.goal_instance_id = ${goalInstanceId}`]), (found) =>
        found.map((row) => row.depends_on),
      ),

    /** Every Goal that waits for another Goal that has not merged yet. */
    waitingGoals: Effect.map(unreleased([]), (found) =>
      HashSet.fromIterable(Iterable.map(found, (row) => row.goal_instance_id)),
    ),

    /** Every scheduled Goal, oldest first. */
    all,

    /**
     * Replaces the Goals this Goal waits for. They must be other Goals of the same project, and no
     * Goal may end up waiting for itself through them.
     */
    setDependencies: Effect.fn("GoalMergeSettingsStore.setDependencies")(function* (
      goalInstanceId: string,
      dependsOn: readonly string[],
    ) {
      const refused = (reason: GoalMergeSettingsRefused["reason"]) =>
        Effect.fail(GoalMergeSettingsRefused.make({ reason }));
      const existing = (id: string) =>
        Effect.flatMap(
          get(id),
          Option.match({ onNone: () => refused("goal_missing"), onSome: Effect.succeed }),
        );
      const goal = yield* existing(goalInstanceId);
      const wanted = EffectArray.dedupe(dependsOn);
      yield* Effect.when(
        refused("self_dependency"),
        Effect.succeed(wanted.includes(goalInstanceId)),
      );
      const json = yield* encodeGoalIds(wanted).pipe(Effect.mapError(unencoded));
      const wantedIds = sql`SELECT value FROM json_each(${json})`;
      // Every wanted Goal is scheduled in this Goal's project, and none of them reaches this Goal
      // along the dependencies the project's scheduled Goals already have.
      const [check] = yield* sql`
        WITH RECURSIVE reach(goal_instance_id) AS (
          ${wantedIds}
          UNION
          SELECT d.depends_on FROM goal_dependencies d
          JOIN reach ON d.goal_instance_id = reach.goal_instance_id
          WHERE d.goal_instance_id IN (SELECT s.goal_instance_id FROM ${scheduled}
            WHERE ss.project_id = ${goal.projectId})
        )
        SELECT count(*) AS found, coalesce(sum(ss.project_id = ${goal.projectId}), 0) AS "sameProject",
          EXISTS (SELECT 1 FROM reach WHERE goal_instance_id = ${goalInstanceId}) AS cycle
        FROM ${scheduled} WHERE s.goal_instance_id IN (${wantedIds})`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(DependencyCheckRow)),
        Effect.mapError(failed),
      );
      yield* Effect.when(refused("goal_missing"), Effect.succeed(check.found < wanted.length));
      yield* Effect.when(refused("other_project"), Effect.succeed(check.sameProject < check.found));
      yield* Effect.when(refused("dependency_cycle"), Effect.succeed(check.cycle));
      const at = yield* now;
      yield* sql
        .withTransaction(
          Effect.andThen(
            sql`DELETE FROM goal_dependencies WHERE goal_instance_id = ${goalInstanceId}`,
            sql`INSERT INTO goal_dependencies (goal_instance_id, depends_on, created_at)
              SELECT ${goalInstanceId}, value, ${at} FROM json_each(${json})`,
          ),
        )
        .pipe(Effect.mapError(failed));
      return wanted;
    }),

    setMerge: Effect.fn("GoalMergeSettingsStore.setMerge")(function* (
      goalInstanceId: string,
      state: GoalMergeState | null,
    ) {
      const json =
        state === null ? null : yield* encodeMerge(state).pipe(Effect.mapError(unencoded));
      yield* touch(
        (at) => sql`UPDATE goal_merge_settings SET merge_json = ${json}, updated_at = ${at}
            WHERE goal_instance_id = ${goalInstanceId}`,
      );
    }),

    /**
     * Marks every pull request whose result was never recorded as one a person checks; none is
     * ever run again.
     */
    markPendingPullRequestsUncertain: Effect.fn(
      "GoalMergeSettingsStore.markPendingPullRequestsUncertain",
    )(function* () {
      const json = yield* encodeMerge(GoalMergeState.cases.PullRequestUncertain.make({})).pipe(
        Effect.mapError(unencoded),
      );
      const pending = (yield* all).filter(
        (mergeSettings) =>
          mergeSettings.merge !== null &&
          GoalMergeState.guards.PullRequestPending(mergeSettings.merge),
      );
      yield* updateEach(
        pending.map((mergeSettings) => mergeSettings.goalInstanceId),
        sql`merge_json = ${json}`,
      );
    }),

    /**
     * Tells these Goals that `target` moved, so they take it in: those that merge into it and
     * whose own merge is not over yet.
     */
    markUpstreamPending: Effect.fn("GoalMergeSettingsStore.markUpstreamPending")(function* (
      goalInstanceIds: ReadonlyArray<string>,
      target: string,
    ) {
      const json = yield* encodeGoalIds(goalInstanceIds).pipe(Effect.mapError(unencoded));
      const found = yield* mergeSettingsStore(
        sql`SELECT ${columns} FROM ${scheduled}
            WHERE s.goal_instance_id IN (SELECT value FROM json_each(${json}))`,
      );
      yield* updateEach(
        found
          .filter(
            (mergeSettings) =>
              mergeSettings.targetBranch === target && !mergeCompleted(mergeSettings.merge),
          )
          .map((mergeSettings) => mergeSettings.goalInstanceId),
        sql`upstream_pending = 1`,
      );
    }),

    setVerifiedHead: (
      goalInstanceId: string,
      head: string | null,
      specVersion: string | null = null,
    ) =>
      touch(
        (
          at,
        ) => sql`UPDATE goal_merge_settings SET verified_head = ${head}, verified_spec_version=${specVersion}, updated_at = ${at}
            WHERE goal_instance_id = ${goalInstanceId}`,
      ),

    /**
     * Consecutive Goal-branch rejections carrying a spec verification; 0 for a Goal without a board
     * row.
     */
    specRejections: (goalInstanceId: string) =>
      sql`SELECT spec_rejections FROM goal_boards WHERE goal_instance_id = ${goalInstanceId}`.pipe(
        rows(SpecRejectionsRow),
        Effect.mapBoth({
          onSuccess: (found) => found[0]?.spec_rejections ?? 0,
          onFailure: failed,
        }),
      ),

    setSpecRejections: (goalInstanceId: string, count: number) =>
      sql`UPDATE goal_boards SET spec_rejections = ${count}
          WHERE goal_instance_id = ${goalInstanceId}`.pipe(Effect.mapError(failed), Effect.asVoid),

    /**
     * Points the Goal at another branch of the user's. Its Goal branch was just moved onto that
     * branch, so nothing of it is waiting to be taken in.
     */
    setTargetBranch: (goalInstanceId: string, branch: string) =>
      touch(
        (at) => sql`UPDATE goal_merge_settings SET target_branch = ${branch},
            upstream_pending = 0, updated_at = ${at} WHERE goal_instance_id = ${goalInstanceId}`,
      ),

    setUpstreamPending: (goalInstanceId: string, pending: boolean) =>
      touch(
        (at) => sql`UPDATE goal_merge_settings SET upstream_pending = ${pending ? 1 : 0},
            updated_at = ${at} WHERE goal_instance_id = ${goalInstanceId}`,
      ),

    /** The project's protected branches; main and staging until the user picks. */
    protectedBranches: (projectId: string) =>
      sql`SELECT protected_branches_json FROM project_board_settings
          WHERE project_id = ${projectId}`.pipe(
        rows(SettingsRow),
        Effect.mapBoth({
          onSuccess: (found): readonly string[] =>
            found[0] === undefined ? defaultProtectedBranches : found[0].protected_branches_json,
          onFailure: failed,
        }),
      ),

    setProtectedBranches: Effect.fn("GoalMergeSettingsStore.setProtectedBranches")(function* (
      projectId: string,
      branches: readonly string[],
    ) {
      const checked = yield* Schema.decodeEffect(ProtectedBranches)(
        EffectArray.dedupe(branches),
      ).pipe(Effect.mapError(() => GoalMergeSettingsRefused.make({ reason: "invalid_branch" })));
      const json = yield* encodeBranches(checked).pipe(Effect.mapError(unencoded));
      yield* sql`INSERT INTO project_board_settings (project_id, protected_branches_json)
          VALUES (${projectId}, ${json})
          ON CONFLICT(project_id) DO UPDATE SET protected_branches_json = excluded.protected_branches_json`.pipe(
        Effect.mapError(failed),
      );
      return checked;
    }),
  };
});

/** Goal merge settings of the Goal Scheduler. Owner process only. */
export class GoalMergeSettingsStore extends Context.Service<
  GoalMergeSettingsStore,
  Effect.Success<typeof make>
>()("memory-agent/goal-board/goal-merge-settings/GoalMergeSettingsStore") {
  static readonly layer = Layer.effect(GoalMergeSettingsStore, make);
}
