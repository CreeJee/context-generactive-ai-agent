import { Effect, Match, Predicate } from "effect";
import type {
  BoardEditRefused,
  GoalTaskWorktreeFailed,
  GoalMergeSettingsRefused,
  DeveloperDecisionRefused,
  BoardIntentRefused,
  BoardStartRefused,
  PersistedQueueItemsFailed,
  PlanDependenciesRejected,
  PlanExpectedResultsRejected,
} from "memory-agent";

/**
 * The engine API refusal for each expected Goal board failure, by tag: refusals and conflicts carry
 * their reason, storage and git failures a fixed code. The cause (SQL, paths, command output)
 * never leaves the server. A handler passes the entries for the tags it can fail with to
 * `Effect.catchTags`.
 */
export const boardRefusal = {
  SessionNotFound: () => Effect.fail({ error: "session_not_found" } as const),
  ProjectNotFound: () => Effect.fail({ error: "project_not_found" } as const),
  GoalMergeSettingsRefused: ({ reason }: GoalMergeSettingsRefused) =>
    Effect.fail(
      reason === "invalid_branch"
        ? ({ error: "invalid_board_settings" } as const)
        : { error: reason },
    ),
  DeveloperDecisionRefused: ({ reason }: DeveloperDecisionRefused) =>
    Effect.fail({ error: reason }),
  BoardIntentRefused: ({ reason }: BoardIntentRefused) => Effect.fail({ error: reason }),
  BoardEditRefused: ({ reason }: BoardEditRefused) => Effect.fail({ error: reason }),
  BoardStartRefused: ({ reason }: BoardStartRefused) => Effect.fail({ error: reason }),
  PlanDependenciesRejected: ({ issues }: PlanDependenciesRejected) =>
    Effect.fail({ error: "plan_dependencies_rejected", issues } as const),
  PlanExpectedResultsRejected: ({ unknown }: PlanExpectedResultsRejected) =>
    Effect.fail({ error: "plan_expected_results_rejected", unknown } as const),
  PersistedQueueItemsFailed: ({ reason }: PersistedQueueItemsFailed) =>
    Effect.fail(
      Match.valueTags(reason, {
        // The dead letter was requeued or finished meanwhile.
        NotFound: () => ({ error: "queue_item_changed" }) as const,
        NotDeadLettered: () => ({ error: "queue_item_changed" }) as const,
        StorageFailed: () => ({ error: "board_storage_failed" }) as const,
      }),
    ),
  GoalTaskWorktreeFailed: ({ reason }: GoalTaskWorktreeFailed) =>
    Effect.fail(
      Predicate.isTagged(reason, "InUse")
        ? ({ error: "worktree_in_use" } as const)
        : ({ error: "worktree_failed" } as const),
    ),
  BoardStorageFailed: () => Effect.fail({ error: "board_storage_failed" } as const),
  GoalStateStorageError: () => Effect.fail({ error: "goal_state_storage_failed" } as const),
  GoalMergeSettingsStorageFailed: () =>
    Effect.fail({ error: "goal_merge_settings_storage_failed" } as const),
  SqlError: () => Effect.fail({ error: "storage_failed" } as const),
  SchemaError: () => Effect.fail({ error: "storage_failed" } as const),
};
