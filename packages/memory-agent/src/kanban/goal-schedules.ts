import {
  Array as EffectArray,
  Clock,
  Context,
  Effect,
  HashMap,
  HashSet,
  Iterable,
  Layer,
  MutableHashSet,
  Option,
  Record,
  Schema,
} from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import { GoalMergeState, ProtectedBranches } from "./contracts.ts";

export { GoalMergeState, ProtectedBranches };

/**
 * What the project scheduler stores about kanban Goals (docs/kanban-orchestration.md "프로젝트
 * 스케줄러"): each Goal's target branch, the Goals it waits for, where its merge into the target
 * stands, and the branches a project never merges into on its own. Where a Goal stands among the
 * project's Goals is the priority tree's (`GoalOrder`); the row's old priority column is unused.
 */

/** Branches a project protects when the user has not chosen any. */
export const defaultProtectedBranches = ["main", "staging"] as const;

const settledMerge = GoalMergeState.match({
  Merged: () => true,
  ManualMerge: () => true,
  PullRequestPending: () => true,
  PullRequestCreated: () => true,
  PullRequestUncertain: () => true,
  PullRequestFailed: () => true,
  Stopped: () => true,
  ResolvingConflict: () => false,
  Verifying: () => false,
  VerifyFailed: () => false,
  WaitingWorktree: () => false,
  TargetMoving: () => false,
  AwaitingDecision: () => false,
});

/** A merge that is over: nothing more happens to it without a person. */
export const mergeSettled = (state: GoalMergeState | null) => state !== null && settledMerge(state);

const releasingMerge = GoalMergeState.match({
  Merged: () => true,
  ManualMerge: () => true,
  PullRequestPending: () => false,
  PullRequestCreated: () => false,
  PullRequestUncertain: () => false,
  PullRequestFailed: () => false,
  Stopped: () => false,
  ResolvingConflict: () => false,
  Verifying: () => false,
  VerifyFailed: () => false,
  WaitingWorktree: () => false,
  TargetMoving: () => false,
  AwaitingDecision: () => false,
});

/** A Goal that waits for this one may go on: its work is in the target, or a person took it. */
export const mergeReleases = (state: GoalMergeState | null) =>
  state !== null && releasingMerge(state);

const deliveringMerge = GoalMergeState.match({
  Merged: () => true,
  ManualMerge: () => true,
  PullRequestPending: () => false,
  PullRequestCreated: () => true,
  PullRequestUncertain: () => false,
  PullRequestFailed: () => false,
  Stopped: () => false,
  ResolvingConflict: () => false,
  Verifying: () => false,
  VerifyFailed: () => false,
  WaitingWorktree: () => false,
  TargetMoving: () => false,
  AwaitingDecision: () => false,
});

/**
 * The Goal's work left the board: it is in the target, a person merges it by hand, or a pull
 * request holds it. A Goal whose outcomes are all met completes then.
 */
export const mergeDelivers = (state: GoalMergeState | null) =>
  state !== null && deliveringMerge(state);

export interface GoalSchedule {
  readonly goalInstanceId: string;
  readonly projectId: string;
  readonly targetBranch: string | null;
  readonly upstreamPending: boolean;
  readonly merge: GoalMergeState | null;
  readonly verifiedHead: string | null;
}

export class GoalScheduleRefused extends Schema.TaggedError<
  GoalScheduleRefused,
  { readonly brand: unique symbol }
>()("GoalScheduleRefused", {
  reason: Schema.Literals([
    "goal_missing",
    "self_dependency",
    "other_project",
    "dependency_cycle",
    "invalid_branch",
  ]),
}) {}

export const GoalScheduleStorageReason = Schema.TaggedUnion({
  /** The database or a stored row failed; `cause` has the SQL or decode error. */
  Storage: {},
  /** A value the owner made did not encode for storage. */
  Encode: {},
});
export type GoalScheduleStorageReason = typeof GoalScheduleStorageReason.Type;

export class GoalScheduleStorageFailed extends Schema.TaggedError<
  GoalScheduleStorageFailed,
  { readonly brand: unique symbol }
>()("GoalScheduleStorageFailed", {
  reason: GoalScheduleStorageReason,
  cause: Schema.Defect(),
}) {}

const ScheduleRow = Schema.Struct({
  goal_instance_id: Schema.String,
  project_id: Schema.String,
  target_branch: Schema.NullOr(Schema.String),
  upstream_pending: Schema.Literals([0, 1]),
  merge_json: Schema.NullOr(Schema.fromJsonString(GoalMergeState)),
  verified_head: Schema.NullOr(Schema.String),
});
const SpecRejectionsRow = Schema.Struct({ spec_rejections: Schema.Int });
const DependencyRow = Schema.Struct({ goal_instance_id: Schema.String, depends_on: Schema.String });
const SettingsRow = Schema.Struct({
  protected_branches_json: Schema.fromJsonString(ProtectedBranches),
});
const encodeMerge = Schema.encodeEffect(Schema.fromJsonString(GoalMergeState));
const encodeBranches = Schema.encodeEffect(Schema.fromJsonString(ProtectedBranches));

const toSchedule = (row: typeof ScheduleRow.Type): GoalSchedule => ({
  goalInstanceId: row.goal_instance_id,
  projectId: row.project_id,
  targetBranch: row.target_branch,
  upstreamPending: row.upstream_pending === 1,
  merge: row.merge_json,
  verifiedHead: row.verified_head,
});

/** Whether `from` reaches `to` along the dependency edges. */
const reaches = (edges: HashMap.HashMap<string, readonly string[]>, from: string, to: string) => {
  const seen = MutableHashSet.empty<string>();
  const visit = (next: string): boolean => {
    MutableHashSet.add(seen, next);
    return (
      next === to ||
      Option.getOrElse(HashMap.get(edges, next), () => []).some(
        (other) => !MutableHashSet.has(seen, other) && visit(other),
      )
    );
  };
  return visit(from);
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = Clock.currentTimeMillis;
  const failed = (cause: SqlError.SqlError | Schema.SchemaError) =>
    GoalScheduleStorageFailed.make({
      reason: GoalScheduleStorageReason.cases.Storage.make({}),
      cause,
    });
  const unencoded = (cause: Schema.SchemaError) =>
    GoalScheduleStorageFailed.make({
      reason: GoalScheduleStorageReason.cases.Encode.make({}),
      cause,
    });
  const rows =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
    <E, R>(query: Effect.Effect<ReadonlyArray<unknown>, E, R>) =>
      Effect.flatMap(query, Schema.decodeUnknownEffect(Schema.Array(schema)));

  const schedules = (query: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>) =>
    query.pipe(
      rows(ScheduleRow),
      Effect.mapBoth({
        onSuccess: (found) => found.map(toSchedule),
        onFailure: failed,
      }),
    );
  /** Schedules `s` with the project of their Goal instance's session, as `ss.project_id`. */
  const scheduled = sql`kanban_goal_schedules s
    JOIN workflow_goal_instances g ON g.goal_instance_id = s.goal_instance_id
    JOIN sessions ss ON ss.id = g.session_id`;
  const columns = sql`s.goal_instance_id, ss.project_id, s.target_branch, s.upstream_pending,
    s.merge_json, s.verified_head`;
  const get = (goalInstanceId: string) =>
    Effect.map(
      schedules(
        sql`SELECT ${columns} FROM ${scheduled} WHERE s.goal_instance_id = ${goalInstanceId}`,
      ),
      (found) => Option.fromUndefinedOr(found[0]),
    );
  const forProject = (projectId: string) =>
    schedules(
      sql`SELECT ${columns} FROM ${scheduled} WHERE ss.project_id = ${projectId}
          ORDER BY s.created_at`,
    );
  /** Dependency edges among the project's Goals. */
  const edges = (projectId: string) =>
    sql`SELECT d.goal_instance_id, d.depends_on FROM ${scheduled}
        JOIN kanban_goal_dependencies d ON d.goal_instance_id = s.goal_instance_id
        WHERE ss.project_id = ${projectId} ORDER BY d.created_at, d.depends_on`.pipe(
      rows(DependencyRow),
      Effect.mapBoth({
        onSuccess: (found): HashMap.HashMap<string, readonly string[]> =>
          HashMap.fromIterable(
            Record.toEntries(
              Record.map(
                EffectArray.groupBy(found, (row) => row.goal_instance_id),
                (group) => group.map((row) => row.depends_on),
              ),
            ),
          ),
        onFailure: failed,
      }),
    );
  /** One update stamped with the current time. */
  const touch = (update: (at: number) => Effect.Effect<unknown, SqlError.SqlError>) =>
    Effect.flatMap(now, (at) => update(at).pipe(Effect.mapError(failed), Effect.asVoid));

  return {
    /** Records a Goal when its board starts; a restarted board keeps what was recorded. */
    register: Effect.fn("GoalSchedules.register")(function* (goal: {
      readonly goalInstanceId: string;
      readonly targetBranch: string | null;
    }) {
      const at = yield* now;
      yield* sql`INSERT OR IGNORE INTO kanban_goal_schedules
          (goal_instance_id, target_branch, upstream_pending, merge_json, verified_head,
           created_at, updated_at)
          VALUES (${goal.goalInstanceId}, ${goal.targetBranch}, 0, NULL, NULL, ${at}, ${at})`.pipe(
        Effect.mapError(failed),
      );
    }),

    get,
    forProject,
    edges,

    /** Every scheduled Goal, oldest first. */
    all: schedules(sql`SELECT ${columns} FROM ${scheduled} ORDER BY s.created_at`),

    /**
     * Replaces the Goals this Goal waits for. They must be other Goals of the same project, and no
     * Goal may end up waiting for itself through them.
     */
    setDependencies: Effect.fn("GoalSchedules.setDependencies")(function* (
      goalInstanceId: string,
      dependsOn: readonly string[],
    ) {
      const refused = (reason: GoalScheduleRefused["reason"]) =>
        Effect.fail(GoalScheduleRefused.make({ reason }));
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
      const project = HashSet.fromIterable(
        Iterable.map(yield* forProject(goal.projectId), (s) => s.goalInstanceId),
      );
      yield* Effect.forEach(
        wanted,
        (other) =>
          Effect.andThen(
            existing(other),
            Effect.when(refused("other_project"), Effect.succeed(!HashSet.has(project, other))),
          ),
        { discard: true, concurrency: 1 },
      );
      const current = HashMap.set(yield* edges(goal.projectId), goalInstanceId, wanted);
      yield* Effect.when(
        refused("dependency_cycle"),
        Effect.succeed(wanted.some((other) => reaches(current, other, goalInstanceId))),
      );
      const at = yield* now;
      yield* sql
        .withTransaction(
          Effect.andThen(
            sql`DELETE FROM kanban_goal_dependencies WHERE goal_instance_id = ${goalInstanceId}`,
            Effect.forEach(
              wanted,
              (other) => sql`INSERT INTO kanban_goal_dependencies
                (goal_instance_id, depends_on, created_at) VALUES (${goalInstanceId}, ${other}, ${at})`,
              { discard: true, concurrency: 1 },
            ),
          ),
        )
        .pipe(Effect.mapError(failed));
      return wanted;
    }),

    setMerge: Effect.fn("GoalSchedules.setMerge")(function* (
      goalInstanceId: string,
      state: GoalMergeState | null,
    ) {
      const json =
        state === null ? null : yield* encodeMerge(state).pipe(Effect.mapError(unencoded));
      yield* touch(
        (at) => sql`UPDATE kanban_goal_schedules SET merge_json = ${json}, updated_at = ${at}
            WHERE goal_instance_id = ${goalInstanceId}`,
      );
    }),

    setVerifiedHead: (goalInstanceId: string, head: string | null) =>
      touch(
        (at) => sql`UPDATE kanban_goal_schedules SET verified_head = ${head}, updated_at = ${at}
            WHERE goal_instance_id = ${goalInstanceId}`,
      ),

    /** Consecutive Goal-branch rejections carrying a spec check; 0 for a Goal without a board row. */
    specRejections: (goalInstanceId: string) =>
      sql`SELECT spec_rejections FROM kanban_goals WHERE goal_instance_id = ${goalInstanceId}`.pipe(
        rows(SpecRejectionsRow),
        Effect.mapBoth({
          onSuccess: (found) => found[0]?.spec_rejections ?? 0,
          onFailure: failed,
        }),
      ),

    setSpecRejections: (goalInstanceId: string, count: number) =>
      sql`UPDATE kanban_goals SET spec_rejections = ${count}
          WHERE goal_instance_id = ${goalInstanceId}`.pipe(Effect.mapError(failed), Effect.asVoid),

    /**
     * Points the Goal at another branch of the user's. Its Goal branch was just moved onto that
     * branch, so nothing of it is waiting to be taken in.
     */
    setTargetBranch: (goalInstanceId: string, branch: string) =>
      touch(
        (at) => sql`UPDATE kanban_goal_schedules SET target_branch = ${branch},
            upstream_pending = 0, updated_at = ${at} WHERE goal_instance_id = ${goalInstanceId}`,
      ),

    setUpstreamPending: (goalInstanceId: string, pending: boolean) =>
      touch(
        (at) => sql`UPDATE kanban_goal_schedules SET upstream_pending = ${pending ? 1 : 0},
            updated_at = ${at} WHERE goal_instance_id = ${goalInstanceId}`,
      ),

    /** The project's protected branches; main and staging until the user picks. */
    protectedBranches: (projectId: string) =>
      sql`SELECT protected_branches_json FROM kanban_project_settings
          WHERE project_id = ${projectId}`.pipe(
        rows(SettingsRow),
        Effect.mapBoth({
          onSuccess: (found): readonly string[] =>
            found[0] === undefined ? defaultProtectedBranches : found[0].protected_branches_json,
          onFailure: failed,
        }),
      ),

    setProtectedBranches: Effect.fn("GoalSchedules.setProtectedBranches")(function* (
      projectId: string,
      branches: readonly string[],
    ) {
      const checked = yield* Schema.decodeEffect(ProtectedBranches)(
        EffectArray.dedupe(branches),
      ).pipe(Effect.mapError(() => GoalScheduleRefused.make({ reason: "invalid_branch" })));
      const json = yield* encodeBranches(checked).pipe(Effect.mapError(unencoded));
      yield* sql`INSERT INTO kanban_project_settings (project_id, protected_branches_json)
          VALUES (${projectId}, ${json})
          ON CONFLICT(project_id) DO UPDATE SET protected_branches_json = excluded.protected_branches_json`.pipe(
        Effect.mapError(failed),
      );
      return checked;
    }),
  };
});

/** Kanban Goal schedules of the project scheduler. Owner process only. */
export class GoalSchedules extends Context.Service<GoalSchedules, Effect.Success<typeof make>>()(
  "memory-agent/kanban/goal-schedules/GoalSchedules",
) {
  static readonly layer = Layer.effect(GoalSchedules, make);
}
