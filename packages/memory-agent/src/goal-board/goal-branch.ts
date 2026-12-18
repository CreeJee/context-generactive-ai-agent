import { Effect } from "effect";
import type { KanbanMode } from "../kanban/contracts.ts";
import { goalBranchName } from "../kanban/worktree.ts";
import { runProcess } from "../runtime/run-process.ts";

/**
 * The Goal branch a Goal instance has: `ctx/goal/<goalInstanceId>` when its board runs in worktree
 * mode or the branch exists in the project's repository, else null (a sequential board, or a Goal
 * not started yet). A repository git cannot read counts as no branch.
 */
export const goalBranchOf = Effect.fn("GoalBoard.goalBranchOf")(function* (
  projectRoot: string | null,
  goalInstanceId: string,
  mode: KanbanMode | null,
) {
  const branch = goalBranchName(goalInstanceId);
  if (mode === "worktree") return branch;
  if (projectRoot === null) return null;
  return yield* runProcess({
    command: "git",
    args: ["-C", projectRoot, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
  }).pipe(
    Effect.as<string | null>(branch),
    Effect.orElseSucceed(() => null),
  );
});
