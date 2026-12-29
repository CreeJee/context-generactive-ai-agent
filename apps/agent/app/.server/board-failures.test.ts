import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { GoalTaskWorktreeFailed, BoardActionRefused } from "memory-agent";
import { boardRefusal } from "./board-failures";

describe("boardRefusal", () => {
  it.effect("refuses an intent with its reason", () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          boardRefusal.BoardActionRefused(
            BoardActionRefused.make({ reason: "goal_task_not_blocked" }),
          ),
        ),
      ).toEqual({ error: "goal_task_not_blocked" });
    }),
  );

  it.effect("refuses a git failure with a fixed code and never its cause", () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          boardRefusal.GoalTaskWorktreeFailed(
            GoalTaskWorktreeFailed.make({
              operation: "cleanup",
              reason: GoalTaskWorktreeFailed.fields.reason.cases.GitFailed.make({ exitCode: 128 }),
              cause: "fatal: /Users/someone/project is not clean",
            }),
          ),
        ),
      ).toEqual({ error: "worktree_failed" });
    }),
  );
});
