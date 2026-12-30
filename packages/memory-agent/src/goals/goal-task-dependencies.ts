import {
  Array as EffectArray,
  Chunk,
  Data,
  Effect,
  Function as EffectFunction,
  HashMap,
  HashSet,
  Iterable,
  Option,
  Schema,
} from "effect";
import {
  goalTaskWaitsForNobody,
  goalTaskProgressStatus,
  type GoalTaskStatus,
  type GoalTaskProgressStatus,
} from "./goal-task.ts";
import type { GoalTask } from "./goal-state.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/** A dependency defect the model can fix by revising the Plan's Goal task ids or dependsOn. */
export const PlanDependencyIssue = JsonTaggedUnion({
  DuplicateGoalTaskId: { goalTaskId: Schema.String },
  UnknownDependency: { goalTaskId: Schema.String, dependsOn: Schema.String },
  SelfDependency: { goalTaskId: Schema.String },
  DependencyCycle: { cycle: Schema.Array(Schema.String) },
});
export type PlanDependencyIssue = typeof PlanDependencyIssue.Type;

export class PlanDependenciesRejected extends Schema.TaggedError<
  PlanDependenciesRejected,
  { readonly brand: unique symbol }
>()("PlanDependenciesRejected", { issues: Schema.NonEmptyArray(PlanDependencyIssue) }) {}

type DependencyGoalTask = Pick<GoalTask, "id" | "dependsOn"> &
  Partial<Pick<GoalTask, "suspended" | "approval">>;

/** Edges to other existing Goal tasks; unknown and self references carry no ordering. */
const knownDependencies = (goalTasks: readonly DependencyGoalTask[]) => {
  const ids = HashSet.fromIterable(Iterable.map(goalTasks, (goalTask) => goalTask.id));
  return (goalTask: DependencyGoalTask) =>
    EffectArray.dedupe(
      goalTask.dependsOn.filter((id) => id !== goalTask.id && HashSet.has(ids, id)),
    );
};

export function planDependencyIssues(
  goalTasks: readonly DependencyGoalTask[],
): ReadonlyArray<PlanDependencyIssue> {
  const ids = HashSet.fromIterable(Iterable.map(goalTasks, (goalTask) => goalTask.id));
  // Every repeat of an id after its first Goal task is one duplicate.
  const duplicates = goalTasks.flatMap((goalTask, index): PlanDependencyIssue[] =>
    goalTasks.findIndex((other) => other.id === goalTask.id) < index
      ? [PlanDependencyIssue.cases.DuplicateGoalTaskId.make({ goalTaskId: goalTask.id })]
      : [],
  );
  const references = goalTasks.flatMap((goalTask) =>
    EffectArray.dedupe(goalTask.dependsOn).flatMap((dependsOn): PlanDependencyIssue[] =>
      dependsOn === goalTask.id
        ? [PlanDependencyIssue.cases.SelfDependency.make({ goalTaskId: goalTask.id })]
        : HashSet.has(ids, dependsOn)
          ? []
          : [
              PlanDependencyIssue.cases.UnknownDependency.make({
                goalTaskId: goalTask.id,
                dependsOn,
              }),
            ],
    ),
  );

  const edges = knownDependencies(goalTasks);
  const dependencies = HashMap.fromIterable(
    Iterable.map(goalTasks, (goalTask) => [goalTask.id, edges(goalTask)]),
  );
  // Depth-first search; every back edge closes one reported cycle. A Plan is small, so the
  // search recurses as deep as its longest dependency chain.
  const visit = (search: CycleSearch, id: string, path: ReadonlyArray<string>): CycleSearch => {
    const along = EffectArray.append(path, id);
    const searched = EffectArray.reduce(
      Option.getOrElse(HashMap.get(dependencies, id), () => []),
      search,
      (search, next) =>
        Option.match(
          EffectArray.findFirstIndex(along, (onPath) => onPath === next),
          {
            onSome: (index) => ({
              ...search,
              cycles: Chunk.append(
                search.cycles,
                PlanDependencyIssue.cases.DependencyCycle.make({
                  cycle: [...along.slice(index), next],
                }),
              ),
            }),
            onNone: () =>
              HashSet.has(search.finished, next) ? search : visit(search, next, along),
          },
        ),
    );
    return { ...searched, finished: HashSet.add(searched.finished, id) };
  };
  const unsearched: CycleSearch = { cycles: Chunk.empty(), finished: HashSet.empty() };
  // Searches start from the Goal tasks in Plan order, so the cycles are reported in that order.
  const starts = EffectArray.dedupe(Iterable.map(goalTasks, (goalTask) => goalTask.id));
  const { cycles } = EffectArray.reduce(starts, unsearched, (search, id) =>
    HashSet.has(search.finished, id) ? search : visit(search, id, []),
  );
  return [...duplicates, ...references, ...cycles];
}

/**
 * The cycles found so far, and the Goal tasks whose dependencies are all searched. A Chunk adds a
 * cycle without copying the ones before it.
 */
interface CycleSearch {
  readonly cycles: Chunk.Chunk<PlanDependencyIssue>;
  readonly finished: HashSet.HashSet<string>;
}

/** Plan saves reject dependency defects; persisted Plans are only read through goalTaskDependencyState. */
export const validatePlanDependencies = Effect.fnUntraced(function* (
  goalTasks: readonly DependencyGoalTask[],
): Effect.fn.Return<void, PlanDependenciesRejected> {
  const issues = planDependencyIssues(goalTasks);
  if (EffectArray.isReadonlyArrayNonEmpty(issues))
    return yield* PlanDependenciesRejected.make({ issues });
});

/**
 * Status of a Goal task not started yet: ready once every known dependency is done, unless suspended or
 * waiting for approval.
 */
export const notStartedStatus: {
  (
    isDone: (id: string) => boolean,
  ): (goalTasks: readonly DependencyGoalTask[]) => ReturnType<typeof notStartedStatusBody>;
} & typeof notStartedStatusBody = EffectFunction.dual(2, notStartedStatusBody);
function notStartedStatusBody(
  goalTasks: readonly DependencyGoalTask[],
  isDone: (id: string) => boolean,
): (goalTask: DependencyGoalTask) => "ready" | "backlog" {
  const edges = knownDependencies(goalTasks);
  return (goalTask) =>
    goalTaskWaitsForNobody(goalTask) && edges(goalTask).every(isDone) ? "ready" : "backlog";
}

interface AncestorSearch {
  readonly seen: HashSet.HashSet<string>;
  readonly order: Chunk.Chunk<string>;
}

/** Reachable known dependencies of each Goal task in topological order (prerequisites first). */
const ancestorIds = (goalTasks: readonly DependencyGoalTask[]) => {
  const byId = HashMap.fromIterable(
    Iterable.map(goalTasks, (goalTask) => [goalTask.id, goalTask] as const),
  );
  const edges = knownDependencies(goalTasks);
  const visit = (id: string, state: AncestorSearch): AncestorSearch => {
    if (HashSet.has(state.seen, id)) return state;
    const marked: AncestorSearch = { ...state, seen: HashSet.add(state.seen, id) };
    const node = HashMap.get(byId, id);
    if (Option.isNone(node)) return marked;
    const afterDeps = EffectArray.reduce(edges(node.value), marked, (current, dep) =>
      visit(dep, current),
    );
    return { ...afterDeps, order: Chunk.append(afterDeps.order, id) };
  };
  return (goalTask: DependencyGoalTask): ReadonlyArray<string> => {
    const start: AncestorSearch = { seen: HashSet.make(goalTask.id), order: Chunk.empty() };
    return Chunk.toReadonlyArray(
      EffectArray.reduce(edges(goalTask), start, (current, dep) => visit(dep, current)).order,
    );
  };
};

const statusMap = (goalTasks: readonly GoalTask[]) =>
  HashMap.fromIterable(
    Iterable.map(goalTasks, (goalTask) => [goalTask.id, goalTask.status] as const),
  );

/** Whether every reachable known dependency of `goalTask` is done. */
export const dependenciesDone = (goalTasks: readonly GoalTask[]) => {
  const status = statusMap(goalTasks);
  const ancestors = ancestorIds(goalTasks);
  return (goalTask: DependencyGoalTask) =>
    ancestors(goalTask).every((id) => Option.contains(HashMap.get(status, id), "done"));
};

/** Whether every reachable known dependency of `goalTask` is done or committed in verify. */
export const dependenciesCommitted = (goalTasks: readonly GoalTask[]) => {
  const status = statusMap(goalTasks);
  const ancestors = ancestorIds(goalTasks);
  return (goalTask: DependencyGoalTask) =>
    ancestors(goalTask).every((id) =>
      Option.exists(HashMap.get(status, id), (s) => s === "done" || s === "verify"),
    );
};

/**
 * Whether a waiting Goal task may start before its dependencies are done, on the work those in verify
 * committed. Only a worktree board can: there each Goal task's work has a branch of its own.
 */
export const startsEarly = (goalTasks: readonly GoalTask[]) => {
  const committed = dependenciesCommitted(goalTasks);
  return (goalTask: GoalTask) =>
    goalTask.status === "backlog" && goalTaskWaitsForNobody(goalTask) && committed(goalTask);
};

/**
 * Whether a Goal task waits in verify for its dependencies: it started on their committed work and joins
 * the Goal branch after them. Such a Goal task holds no other Goal task back over files they share, because
 * that Goal task may be a dependency sent back for rework, or one the dependency waits for.
 */
export const waitsInVerify = (goalTasks: readonly GoalTask[]) => {
  const done = dependenciesDone(goalTasks);
  return (goalTask: GoalTask) => goalTask.status === "verify" && !done(goalTask);
};

/** Reachable known dependencies currently in verify, prerequisites before dependents. */
export const verifyDependencies = (goalTasks: readonly GoalTask[]) => {
  const status = statusMap(goalTasks);
  const ancestors = ancestorIds(goalTasks);
  return (goalTask: DependencyGoalTask): ReadonlyArray<string> =>
    ancestors(goalTask).filter((id) => Option.contains(HashMap.get(status, id), "verify"));
};

export interface UnmetDependency {
  readonly id: string;
  /** In the model-facing progress vocabulary, which plan texts keep. */
  readonly status: GoalTaskProgressStatus;
}

export interface WaitingGoalTask {
  readonly goalTaskId: string;
  readonly unmet: EffectArray.NonEmptyReadonlyArray<UnmetDependency>;
}

/** Where a Goal task sits in Goal execution's schedule. */
const goalTaskStage = {
  done: "done",
  in_progress: "inProgress",
  verify: "inProgress",
  blocked: "blocked",
  developer_decision: "blocked",
  backlog: "notStarted",
  ready: "notStarted",
} as const satisfies Record<GoalTaskStatus, string>;

export type GoalTaskDependencyState = Data.TaggedEnum<{
  finished: {};
  runnable: {
    readonly ready: ReadonlyArray<string>;
    readonly inProgress: ReadonlyArray<string>;
    readonly waiting: ReadonlyArray<WaitingGoalTask>;
  };
  stalled: {
    readonly blocked: ReadonlyArray<string>;
    readonly waiting: ReadonlyArray<WaitingGoalTask>;
  };
}>;
export const GoalTaskDependencyState = Data.taggedEnum<GoalTaskDependencyState>();

/**
 * Ready Goal tasks have not started and every dependency is done; backlog and ready Goal tasks are both
 * not started, so Goal execution schedules them alike. A Plan saved before validation may
 * still name unknown or self dependencies; those are ignored, while a saved cycle never becomes
 * ready and therefore surfaces as a stall the model can repair with write_plan.
 */
export function goalTaskDependencyState(goalTasks: readonly GoalTask[]): GoalTaskDependencyState {
  const status = HashMap.fromIterable(
    Iterable.map(goalTasks, (goalTask) => [goalTask.id, goalTask.status]),
  );
  const edges = knownDependencies(goalTasks);
  const inStage = (stage: (typeof goalTaskStage)[GoalTaskStatus]) =>
    goalTasks.filter((goalTask) => goalTaskStage[goalTask.status] === stage);
  const inProgress = inStage("inProgress").map((goalTask) => goalTask.id);
  const blocked = inStage("blocked").map((goalTask) => goalTask.id);
  const notStarted = inStage("notStarted").map((goalTask) => ({
    goalTaskId: goalTask.id,
    unmet: edges(goalTask).flatMap((id): UnmetDependency[] => {
      const dependency = Option.getOrElse(HashMap.get(status, id), (): GoalTaskStatus => "done");
      return dependency === "done" ? [] : [{ id, status: goalTaskProgressStatus(dependency) }];
    }),
  }));
  const ready = notStarted
    .filter(({ unmet }) => unmet.length === 0)
    .map(({ goalTaskId }) => goalTaskId);
  const waiting = notStarted.flatMap(({ goalTaskId, unmet }): WaitingGoalTask[] =>
    EffectArray.isReadonlyArrayNonEmpty(unmet) ? [{ goalTaskId, unmet }] : [],
  );
  return ready.length > 0 || inProgress.length > 0
    ? GoalTaskDependencyState.runnable({ ready, inProgress, waiting })
    : blocked.length === 0 && waiting.length === 0
      ? GoalTaskDependencyState.finished()
      : GoalTaskDependencyState.stalled({ blocked, waiting });
}

export const unmetDependencyText = (goalTask: WaitingGoalTask) =>
  `${goalTask.goalTaskId} waits on ${goalTask.unmet.map((dependency) => `${dependency.id} [${dependency.status}]`).join(", ")}`;
