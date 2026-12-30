import {
  Array as EffectArray,
  Context,
  Data,
  Effect,
  Function as EffectFunction,
  HashMap,
  HashSet,
  Iterable,
  Layer,
  Match,
  Option,
  Predicate,
  PubSub,
  Record,
  Ref,
  Result,
  Stream,
} from "effect";
import { BoardSettings } from "../settings/board-settings.ts";
import { GoalStates, type GoalTask, type GoalStateStorageError } from "../goals/goal-state.ts";
import { goalTaskWaitsForNobody } from "../goals/goal-task.ts";
import { startsEarly, waitsInVerify } from "../goals/goal-task-dependencies.ts";
import { GoalTaskAttempts, type BoardGoal, type BoardStorageFailed } from "./goal-task-attempts.ts";
import { GoalExecutionOrder } from "./goal-execution-order.ts";
import {
  GoalMergeSettingsStore,
  type GoalMergeSettingsStorageFailed,
  unblocksDependentGoals,
} from "./goal-merge-settings.ts";
import { DecisionScope, DeveloperDecisions } from "./developer-decision.ts";
import { GoalTaskWorktrees, goalsInRepositoryOf } from "./worktree.ts";

/**
 * The Goal Scheduler allocates free Goal task slots across projects. It considers project order,
 * then Goal Execution Order within a project, then Goal task order within a Plan. A Goal waiting for another
 * Goal to merge takes no slots. Goal orchestration starts the selected Goal tasks and checks for
 * overlapping files through this service.
 *
 * What each Goal could start lives in memory: after a restart the next looks report it again.
 */

interface Bounded {
  readonly boundaries?: readonly string[] | undefined;
}

/** Expected files of `left` that are, contain or lie below an expected file of `right`. */
export const overlappingBoundaries: {
  (right: Bounded): (left: Bounded) => string[];
  (left: Bounded, right: Bounded): string[];
} = EffectFunction.dual(2, (left: Bounded, right: Bounded) =>
  (left.boundaries ?? []).filter((a) =>
    (right.boundaries ?? []).some(
      (b) =>
        a === b ||
        a.startsWith(`${b.replace(/\/$/u, "")}/`) ||
        b.startsWith(`${a.replace(/\/$/u, "")}/`),
    ),
  ),
);

/** How a Goal task's expected files meet another Goal's Goal tasks. */
type CrossGoalOverlap = Data.TaggedEnum<{
  None: {};
  /** The other Goal task is running; this Goal task waits until it finishes. */
  Running: {
    readonly otherGoalInstanceId: string;
    readonly otherGoalTaskId: string;
  };
  /** The other Goal task is done but its Goal is not merged, and nobody chose an order yet. */
  Unmerged: {
    readonly otherGoalInstanceId: string;
    readonly otherGoalTaskId: string;
    readonly files: readonly string[];
  };
  /** A person chose to wait for the other Goal's merge. */
  Waiting: {
    readonly otherGoalInstanceId: string;
    readonly otherGoalTaskId: string;
  };
}>;
const CrossGoalOverlap = Data.taggedEnum<CrossGoalOverlap>();

/** A Goal task a Goal could start now, with its place in the priority tree. */
interface Candidate {
  readonly goal: BoardGoal;
  readonly goalTaskId: string;
  /** Project place, Goal place in its project, Goal task place in its Plan. */
  readonly key: readonly [number, number, number];
}

const byKey = (a: Candidate, b: Candidate) =>
  a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2];

/** Slots not handed out yet, and how many each Goal holds. */
interface Slots {
  readonly left: number;
  readonly given: HashMap.HashMap<string, number>;
}

/** Hands `free` slots to the candidates in order; a Goal takes no more than its mode allows. */
const assign = (
  candidates: readonly Candidate[],
  held: HashMap.HashMap<string, number>,
  free: number,
  limit: number,
): Record.ReadonlyRecord<string, readonly string[]> => {
  const [, assigned] = EffectArray.mapAccum(
    candidates,
    { left: free, given: held },
    (slots: Slots, candidate): readonly [Slots, Option.Option<Candidate>] => {
      const id = candidate.goal.goalInstanceId;
      const mine = Option.getOrElse(HashMap.get(slots.given, id), () => 0);
      const cap = candidate.goal.mode === "sequential" ? 1 : limit;
      return slots.left <= 0 || mine >= cap
        ? [slots, Option.none()]
        : [
            { left: slots.left - 1, given: HashMap.set(slots.given, id, mine + 1) },
            Option.some(candidate),
          ];
    },
  );
  return Record.map(
    EffectArray.groupBy(
      EffectArray.getSomes(assigned),
      (candidate) => candidate.goal.goalInstanceId,
    ),
    (taken) => taken.map((candidate) => candidate.goalTaskId),
  );
};

/**
 * A Goal task of the waiting Goal waits for a running Goal task of the other Goal. `stale` from the start
 * of the waiting board's look until that look finds the Goal task waiting again.
 */
interface Notice {
  readonly waiting: string;
  readonly running: string;
  readonly stale: boolean;
}

const make = Effect.gen(function* () {
  const attempts = yield* GoalTaskAttempts;
  const worktrees = yield* GoalTaskWorktrees;
  const mergeSettingsStore = yield* GoalMergeSettingsStore;
  const settings = yield* BoardSettings;
  const goalStates = yield* GoalStates;
  const decisions = yield* DeveloperDecisions;
  const goalExecutionOrder = yield* GoalExecutionOrder;
  // The Goal tasks each Goal's last look could start.
  const demand = yield* Ref.make(HashMap.empty<string, readonly GoalTask[]>());
  const notices = yield* Ref.make(HashMap.empty<string, Notice>());
  const wakeups = yield* PubSub.unbounded<string>();

  const poke = (goalInstanceId: string) => PubSub.publish(wakeups, goalInstanceId);

  /** Goals this one waits for that have not merged yet. */
  const waitingOn = mergeSettingsStore.unreleasedDependencies;

  /** Wakes every board of the project, after something they wait on may have changed. */
  const pokeProject = Effect.fnUntraced(function* (projectId: string) {
    const goals = yield* attempts.activeGoalsOfProject(projectId);
    yield* Effect.forEach(goals, (goal) => poke(goal.goalInstanceId), {
      discard: true,
      concurrency: 1,
    });
  });

  /** Wakes every board, after the order of projects changed. */
  const pokeAll = Effect.flatMap(attempts.activeGoals, (goals) =>
    Effect.forEach(goals, (goal) => poke(goal.goalInstanceId), { discard: true, concurrency: 1 }),
  );

  /**
   * What another Goal could start now: the Goal tasks its last look reported, as far as they are still
   * ready and not held (a Goal nobody heard from yet offers all of those).
   */
  const startable = Effect.fnUntraced(function* (
    goal: BoardGoal,
    reported: readonly GoalTask[] | undefined,
  ) {
    const state = yield* goalStates.get(goal.sessionId);
    const ids =
      reported === undefined
        ? null
        : HashSet.fromIterable(Iterable.map(reported, (goalTask) => goalTask.id));
    const goalTasks = state.plan?.goalTasks ?? [];
    const early = startsEarly(goalTasks);
    return goalTasks.filter(
      (goalTask) =>
        (goalTask.status === "ready" || (goal.mode === "worktree" && early(goalTask))) &&
        goalTaskWaitsForNobody(goalTask) &&
        (ids === null || HashSet.has(ids, goalTask.id)),
    );
  });

  return {
    /** Goal instances whose boards should look again. */
    wakeups: Stream.fromPubSub(wakeups),

    poke,
    pokeProject,
    waitingOn,

    /**
     * Which of the Goal tasks the Goal could start (`planned`, in its Plan order) it may start now.
     * Every Goal's look reports its startable Goal tasks; the free slots go to the first Goal tasks in the
     * priority tree, so a Goal placed lower waits while a higher one can use the slots. Goals that
     * got Goal tasks are woken to start them.
     */
    grant: Effect.fn("GoalScheduler.grant")(function* (
      goal: BoardGoal,
      planned: readonly GoalTask[],
    ) {
      yield* Ref.update(demand, HashMap.set(goal.goalInstanceId, planned));
      const limit = (yield* settings.concurrency).effective;
      const active = yield* attempts.activeGoals;
      const held = yield* attempts.outstanding;
      const known = yield* Ref.get(demand);
      const projectPlace = HashMap.fromIterable(
        Iterable.map(
          yield* goalExecutionOrder.projects,
          (projectId, index) => [projectId, index] as const,
        ),
      );
      const goalPlace = yield* goalExecutionOrder.goalPlaces(
        HashSet.fromIterable(Iterable.map(active, (other) => other.projectId)),
      );
      // A Goal waiting for another Goal's merge takes no slots.
      const waiting = yield* mergeSettingsStore.waitingGoals;
      const ready = active.filter((other) => !HashSet.has(waiting, other.goalInstanceId));
      const candidates = (yield* Effect.forEach(
        ready,
        (other) =>
          Effect.map(
            other.goalInstanceId === goal.goalInstanceId
              ? Effect.succeed(planned)
              : startable(other, Option.getOrUndefined(HashMap.get(known, other.goalInstanceId))),
            (wanted) =>
              wanted.map((goalTask, index): Candidate => ({
                goal: other,
                goalTaskId: goalTask.id,
                key: [
                  Option.getOrElse(
                    HashMap.get(projectPlace, other.projectId),
                    () => Number.POSITIVE_INFINITY,
                  ),
                  Option.getOrElse(
                    HashMap.get(goalPlace, other.sessionId),
                    () => Number.POSITIVE_INFINITY,
                  ),
                  goalTask.status === "in_progress" ? -1 : index,
                ],
              })),
          ),
        { concurrency: 1 },
      )).flat();
      const total = HashMap.reduce(held, 0, (sum, count) => sum + count);
      const assigned = assign(candidates.toSorted(byKey), held, limit - total, limit);
      const mine = HashSet.fromIterable(
        Option.getOrElse(Record.get(assigned, goal.goalInstanceId), () => []),
      );
      // The other Goals' Goal tasks are theirs to start: wake those Goals.
      yield* Effect.forEach(
        Record.keys(assigned).filter((id) => id !== goal.goalInstanceId),
        poke,
        { discard: true, concurrency: 1 },
      );
      return planned.filter((goalTask) => HashSet.has(mine, goalTask.id));
    }),

    /** Forgets what a stopped Goal could start, so its Goal tasks take no slots. */
    forget: (goalInstanceId: string) => Ref.update(demand, HashMap.remove(goalInstanceId)),

    /**
     * How the Goal task's expected files meet the Goal tasks of the project's other unmerged Goals. A Goal task
     * of another Goal that runs comes first; a finished one of an unmerged Goal needs a person,
     * unless a person already chose.
     */
    crossGoalOverlap: Effect.fn("GoalScheduler.crossGoalOverlap")(function* (
      goal: BoardGoal,
      goalTask: GoalTask,
    ): Effect.fn.Return<
      CrossGoalOverlap,
      BoardStorageFailed | GoalMergeSettingsStorageFailed | GoalStateStorageError
    > {
      if ((goalTask.boundaries ?? []).length === 0) return CrossGoalOverlap.None();
      // By repository, not folder: a Goal started in another worktree of it merges the same files.
      const others = yield* goalsInRepositoryOf(
        worktrees,
        goal,
        yield* attempts.otherActiveGoals(goal.goalInstanceId),
      );
      /** How the Goal task meets one Goal task of another Goal, when it does. */
      const overlapWith = (
        other: BoardGoal,
        otherGoalTask: GoalTask,
      ): Effect.Effect<Option.Option<CrossGoalOverlap>, BoardStorageFailed> => {
        const files = overlappingBoundaries(goalTask, otherGoalTask);
        const met = {
          otherGoalInstanceId: other.goalInstanceId,
          otherGoalTaskId: otherGoalTask.id,
        };
        return files.length === 0
          ? Effect.succeedNone
          : Match.value(otherGoalTask.status).pipe(
              Match.when(Match.is("in_progress", "verify"), () =>
                Effect.succeedSome(CrossGoalOverlap.Running(met)),
              ),
              Match.when("done", () =>
                Effect.map(
                  decisions.overlapChoice(
                    DecisionScope.GoalTask({
                      sessionId: goal.sessionId,
                      goalInstanceId: goal.goalInstanceId,
                      goalTaskId: goalTask.id,
                    }),
                    other.goalInstanceId,
                  ),
                  (choice) =>
                    Option.match(choice, {
                      onNone: () => Option.some(CrossGoalOverlap.Unmerged({ ...met, files })),
                      // A person who chose to go ahead is not asked again.
                      onSome: (choice) =>
                        choice === "proceed"
                          ? Option.none()
                          : Option.some(CrossGoalOverlap.Waiting(met)),
                    }),
                ),
              ),
              Match.orElse(() => Effect.succeedNone),
            );
      };
      /**
       * The Goal tasks of a Goal that still counts: unmerged, and still the session's Goal. One that
       * waits in verify for its own dependencies holds nothing back (`waitsInVerify`).
       */
      const goalTasksOf = (other: BoardGoal) =>
        Effect.gen(function* () {
          const mergeSettings = yield* mergeSettingsStore.get(other.goalInstanceId);
          if (Option.exists(mergeSettings, (found) => unblocksDependentGoals(found.merge)))
            return [];
          if ((yield* goalStates.goalInstanceId(other.sessionId)) !== other.goalInstanceId)
            return [];
          const goalTasks = (yield* goalStates.get(other.sessionId)).plan?.goalTasks ?? [];
          return goalTasks.filter(Predicate.not(waitsInVerify(goalTasks)));
        });
      // The first Goal task that meets this one decides; the Goals and their Goal tasks are read in order.
      const first = yield* Stream.fromIterable(others).pipe(
        Stream.mapEffect((other) =>
          Effect.map(goalTasksOf(other), (goalTasks) =>
            goalTasks.map((goalTask) => [other, goalTask] as const),
          ),
        ),
        Stream.flattenIterable,
        Stream.mapEffect(([other, goalTask]) => overlapWith(other, goalTask)),
        Stream.filter(Option.isSome),
        Stream.runHead,
      );
      return Option.getOrElse(Option.flatten(first), () => CrossGoalOverlap.None());
    }),

    /**
     * Records that a Goal task of `goal` waits for a running Goal task of another Goal. A notice the board's
     * previous look did not record wakes the other board, so both boards hear about it.
     */
    notice: Effect.fn("GoalScheduler.notice")(function* (
      goalInstanceId: string,
      goalTaskId: string,
      other: { readonly otherGoalInstanceId: string; readonly otherGoalTaskId: string },
    ) {
      const key = `${goalInstanceId}/${goalTaskId}~${other.otherGoalInstanceId}/${other.otherGoalTaskId}`;
      const notice: Notice = {
        waiting: goalInstanceId,
        running: other.otherGoalInstanceId,
        stale: false,
      };
      const added = yield* Ref.modify(notices, (known) => [
        !HashMap.has(known, key),
        HashMap.set(known, key, notice),
      ]);
      yield* Effect.when(poke(other.otherGoalInstanceId), Effect.succeed(added));
    }),

    /**
     * Starts a look of `goal`'s board: the notices its previous look did not record again are
     * dropped, and the others wait for this look to record them again.
     */
    reviewNotices: (goalInstanceId: string) =>
      Ref.update(
        notices,
        HashMap.filterMap((notice) =>
          notice.waiting !== goalInstanceId
            ? Result.succeed(notice)
            : notice.stale
              ? Result.failVoid
              : Result.succeed({ ...notice, stale: true }),
        ),
      ),

    /** Drops the notices of Goal tasks of `goal` that waited, once its board stops. */
    clearNotices: (goalInstanceId: string) =>
      Ref.update(
        notices,
        HashMap.filter((notice) => notice.waiting !== goalInstanceId),
      ),

    /** The file overlap notices a board is part of, as stable keys. */
    notices: (goalInstanceId: string) =>
      Effect.map(Ref.get(notices), (known) =>
        Array.from(
          HashMap.keys(
            HashMap.filter(
              known,
              (notice) =>
                !notice.stale &&
                (notice.waiting === goalInstanceId || notice.running === goalInstanceId),
            ),
          ),
        ).toSorted(),
      ),

    /** Moves a conversation's Goal in its project's order and lets the project's boards look again. */
    moveGoal: Effect.fn("GoalScheduler.moveGoal")(function* (
      projectId: string,
      sessionId: string,
      before: string | null,
    ) {
      const order = yield* goalExecutionOrder.moveGoal(projectId, sessionId, before);
      yield* pokeProject(projectId);
      return order;
    }),

    /** Moves a project in the order of projects and lets every board look again. */
    moveProject: Effect.fn("GoalScheduler.moveProject")(function* (
      projectId: string,
      before: string | null,
    ) {
      const order = yield* goalExecutionOrder.moveProject(projectId, before);
      yield* pokeAll;
      return order;
    }),

    /** Sets the Goals a Goal waits for; a cycle or a Goal of another project is refused. */
    setDependencies: Effect.fn("GoalScheduler.setDependencies")(function* (
      goalInstanceId: string,
      dependsOn: readonly string[],
    ) {
      const saved = yield* mergeSettingsStore.setDependencies(goalInstanceId, dependsOn);
      const mergeSettings = yield* mergeSettingsStore.get(goalInstanceId);
      yield* Effect.transposeOption(
        Option.map(mergeSettings, (found) => pokeProject(found.projectId)),
      );
      return saved;
    }),
  };
});

/** The Goal Scheduler of this owner's Goal boards. */
export class GoalScheduler extends Context.Service<GoalScheduler, Effect.Success<typeof make>>()(
  "memory-agent/goal-board/goal-scheduler/GoalScheduler",
) {
  static readonly layer = Layer.effect(GoalScheduler, make);
}
