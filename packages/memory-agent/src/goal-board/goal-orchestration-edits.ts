import { Array as Arr, Effect, HashMap, HashSet, Iterable, Match, Option } from "effect";
import { BoardEdit, type GoalTaskDraft, type GoalTaskPatch } from "../goals/board-edit-rules.ts";
import type { BoardAuthor } from "../goals/goal-task.ts";
import type { GoalTask, GoalStates } from "../goals/goal-state.ts";

/**
 * Board edits Goal orchestration composes from single Goal task changes. Each change is checked and
 * saved against the Plan as it is at that moment, so a change made meanwhile is never overwritten.
 */
export const goalOrchestrationEdits = (goalStates: GoalStates["Service"]) => {
  /**
   * Adds a Goal task and returns it as saved, with the id the owner gave it. `splitDepth` is the owner's
   * own field for a split's parts; the model's GoalTaskDraft never has it, and the saved Goal task keeps it.
   */
  const addGoalTask = Effect.fnUntraced(function* (
    sessionId: string,
    goalTask: GoalTaskDraft & { readonly splitDepth?: GoalTask["splitDepth"] },
    author: BoardAuthor,
  ) {
    const before = yield* goalStates.get(sessionId);
    const known = HashSet.fromIterable(
      Iterable.map(before.plan?.goalTasks ?? [], (goalTask) => goalTask.id),
    );
    const result = yield* goalStates.editBoard(
      sessionId,
      // A plain case, not `make`, which could drop the owner's `splitDepth`; the AddGoalTask edit
      // spreads the draft into the Goal task it saves.
      { _tag: "AddGoalTask", planVersion: before.plan?.version ?? 0, goalTask },
      author,
    );
    return Match.valueTags(result, {
      Applied: ({ state }) =>
        Option.fromUndefinedOr(
          state.plan?.goalTasks.find((goalTask) => !HashSet.has(known, goalTask.id)),
        ),
      Requested: () => Option.none<GoalTask>(),
    });
  });

  const editGoalTask = Effect.fnUntraced(function* (
    sessionId: string,
    goalTaskId: string,
    patch: GoalTaskPatch,
    author: BoardAuthor,
  ) {
    const current = yield* goalStates.get(sessionId);
    return yield* goalStates.editBoard(
      sessionId,
      BoardEdit.cases.EditGoalTask.make({
        planVersion: current.plan?.version ?? 0,
        goalTaskId,
        patch,
      }),
      author,
    );
  });

  const cancelGoalTask = Effect.fnUntraced(function* (
    sessionId: string,
    goalTaskId: string,
    author: BoardAuthor,
  ) {
    const current = yield* goalStates.get(sessionId);
    return yield* goalStates.editBoard(
      sessionId,
      BoardEdit.cases.CancelGoalTask.make({ planVersion: current.plan?.version ?? 0, goalTaskId }),
      author,
    );
  });

  /**
   * Points every Goal task that depends on one of `replaced` at `replacements` instead, then takes the
   * replaced Goal tasks off the board.
   */
  const replaceGoalTasks = Effect.fnUntraced(function* (
    sessionId: string,
    replaced: readonly string[],
    replacements: readonly string[],
    author: BoardAuthor,
  ) {
    const gone = HashSet.fromIterable(replaced);
    const goalTasks = (yield* goalStates.get(sessionId)).plan?.goalTasks ?? [];
    const dependents = goalTasks.filter(
      (goalTask) =>
        !HashSet.has(gone, goalTask.id) && goalTask.dependsOn.some((id) => HashSet.has(gone, id)),
    );
    const dependsOn = HashMap.fromIterable(
      Iterable.map(goalTasks, (goalTask) => [goalTask.id, goalTask.dependsOn]),
    );
    // A replaced Goal task another replaced Goal task depends on is cancelled after it.
    const cancelOrder = (remaining: readonly string[]): readonly string[] => {
      const leaf = remaining.find(
        (id) =>
          !remaining.some(
            (other) =>
              other !== id &&
              Option.exists(HashMap.get(dependsOn, other), (deps) => deps.includes(id)),
          ),
      );
      // A cycle among them cannot be cancelled in any order; the refusal names it.
      const next = leaf === undefined ? remaining : [leaf];
      return remaining.length === 0
        ? []
        : [...next, ...cancelOrder(remaining.filter((id) => !next.includes(id)))];
    };
    const order = cancelOrder(replaced);
    yield* Effect.forEach(
      dependents,
      (goalTask) =>
        editGoalTask(
          sessionId,
          goalTask.id,
          {
            dependsOn: Arr.dedupe(
              goalTask.dependsOn.flatMap((id) => (HashSet.has(gone, id) ? replacements : [id])),
            ),
          },
          author,
        ),
      { discard: true, concurrency: 1 },
    );
    yield* Effect.forEach(order, (goalTaskId) => cancelGoalTask(sessionId, goalTaskId, author), {
      discard: true,
      concurrency: 1,
    });
  });

  return { addGoalTask, editGoalTask, cancelGoalTask, replaceGoalTasks };
};
