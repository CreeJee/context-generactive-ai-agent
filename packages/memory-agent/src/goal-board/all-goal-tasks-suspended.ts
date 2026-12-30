import { Array as Arr, HashMap, HashSet, Iterable, Option } from "effect";
import { retryStopped } from "../runtime/supervised-retry.ts";
import type { GoalTask } from "../goals/contracts.ts";
import type { SupervisedRetryHealth } from "../runtime/supervised-retry.ts";
import type { GoalChange } from "./contracts.ts";

/** What `areAllGoalTasksSuspended` reads of a Goal task, with its progress's `notBefore`. */
export interface BoardGoalTaskState {
  readonly id: string;
  readonly status: GoalTask["status"];
  readonly dependsOn: readonly string[];
  readonly suspended?: GoalTask["suspended"];
  readonly approval?: GoalTask["approval"];
  readonly notBefore: number | null;
}

export interface AllGoalTasksSuspendedInput {
  /** The board runs: its Plan is executing. */
  readonly active: boolean;
  readonly goalPaused: boolean;
  readonly orchestration: SupervisedRetryHealth;
  readonly goalChange: GoalChange | null;
  readonly openDecisions: number;
  readonly goalTasks: readonly BoardGoalTaskState[];
}

/**
 * Whether every Goal task left on the board waits for a person who suspended it: nothing runs, nothing waits for
 * time, approval, a decision or a block, and every backlog/ready Goal task is suspended or depends
 * (transitively, through unfinished Goal tasks) on a suspended unfinished Goal task. Moves no Goal task.
 */
export const areAllGoalTasksSuspended = (input: AllGoalTasksSuspendedInput): boolean => {
  const unfinished = input.goalTasks.filter((goalTask) => goalTask.status !== "done");
  const byId = HashMap.fromIterable(
    Iterable.map(unfinished, (goalTask) => [goalTask.id, goalTask] as const),
  );
  const behindSuspended = (goalTask: BoardGoalTaskState, seen: HashSet.HashSet<string>): boolean =>
    goalTask.suspended !== undefined ||
    goalTask.dependsOn.some((id) =>
      HashSet.has(seen, id)
        ? false
        : Option.match(HashMap.get(byId, id), {
            onNone: () => false,
            onSome: (dependency) => behindSuspended(dependency, HashSet.add(seen, id)),
          }),
    );
  return (
    input.active &&
    !input.goalPaused &&
    !retryStopped(input.orchestration) &&
    input.goalChange === null &&
    input.openDecisions === 0 &&
    Arr.isArrayNonEmpty(unfinished) &&
    input.goalTasks.every(
      (goalTask) =>
        goalTask.status !== "in_progress" &&
        goalTask.status !== "verify" &&
        goalTask.status !== "blocked" &&
        goalTask.notBefore === null &&
        goalTask.approval === undefined,
    ) &&
    unfinished.every(
      (goalTask) =>
        (goalTask.status !== "backlog" && goalTask.status !== "ready") ||
        behindSuspended(goalTask, HashSet.make(goalTask.id)),
    )
  );
};
