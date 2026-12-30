import {
  Data,
  Effect,
  Function as EffectFunction,
  HashSet,
  Iterable,
  Match,
  Schema,
  Struct,
} from "effect";
import { optionalProperty } from "../optional-property.ts";
import {
  BoardAuthor,
  goalTaskContractKeys,
  type GoalTaskApproval,
  type GoalTaskApprovalReview,
  type GoalTaskStatus,
} from "./goal-task.ts";
import {
  BoardEdit,
  BoardEditRefusalReason,
  GoalTaskList,
  GoalTaskPatch,
  UserChange,
  type BoardEditResultCases,
  type ExpectedResult,
  type PlanArtifact,
  type GoalTask,
} from "./contracts.ts";
import {
  notStartedStatus,
  startsEarly,
  validatePlanDependencies,
  type PlanDependenciesRejected,
} from "./goal-task-dependencies.ts";
import {
  type PlanExpectedResultsRejected,
  validateGoalTaskExpectedResults,
} from "./goal-task-expected-results.ts";

export {
  BoardEdit,
  BoardIntent,
  GoalTaskDraft,
  GoalTaskList,
  GoalTaskPatch,
  UserChange,
  UserChangeRequest,
  UserChangeRequestStatus,
} from "./contracts.ts";

/** Answer to a board change: the saved state, or the request stored for an executing Goal task. */
export type BoardEditResult = BoardEditResultCases;
export const BoardEditResult = Data.taggedEnum<BoardEditResult>();

export class BoardEditRefused extends Schema.TaggedError<
  BoardEditRefused,
  { readonly brand: unique symbol }
>()("BoardEditRefused", {
  reason: BoardEditRefusalReason,
}) {}

/**
 * A change the owner saves on the Plan, a request it stores for an executing Goal task, or the Plan's
 * end without completion.
 */
export type BoardEditPlan = Data.TaggedEnum<{
  Apply: { readonly plan: PlanArtifact; readonly detail: string };
  Request: { readonly goalTaskId: string; readonly change: UserChange };
  Close: { readonly plan: PlanArtifact; readonly detail: string };
}>;
export const BoardEditPlan = Data.taggedEnum<BoardEditPlan>();

/** A completed or closed Plan takes no more changes. */
export const planEnded = (plan: PlanArtifact) =>
  plan.status === "completed" || plan.status === "closed";

/**
 * Ends a Plan without completing it. Done Goal tasks keep their evidence; every other Goal task stays on the
 * Plan as blocked and not suspended, so nothing assigns it again. The version stays: closing is not a
 * change of the Goal tasks a user edits against.
 */
export const closedPlan = (plan: PlanArtifact): PlanArtifact => ({
  ...plan,
  status: "closed",
  goalTasks: plan.goalTasks.map((goalTask) =>
    goalTask.status === "done"
      ? goalTask
      : { ...Struct.omit(goalTask, ["suspended", "approval"]), status: "blocked" },
  ),
});

/** Executing Goal tasks are the planner's; a user change to one waits as a request. */
const waitsForPlanner = (author: BoardAuthor, status: GoalTaskStatus) =>
  BoardAuthor.match(author, {
    User: () => status === "in_progress",
    Run: () => false,
  });

/** A patched contract field: absent keeps it, null clears it. */
const field = <A>(current: A | undefined, next: A | null | undefined) =>
  next === undefined ? current : (next ?? undefined);

const patched = (goalTask: GoalTask, patch: GoalTaskPatch): GoalTask => {
  const { boundaries, risk, requiredEvidence, developerDecision, ...core } = patch;
  return {
    ...Struct.omit(goalTask, goalTaskContractKeys),
    ...core,
    ...optionalProperty("boundaries", field(goalTask.boundaries, boundaries)),
    ...optionalProperty("risk", field(goalTask.risk, risk)),
    ...optionalProperty("requiredEvidence", field(goalTask.requiredEvidence, requiredEvidence)),
    ...optionalProperty("developerDecision", field(goalTask.developerDecision, developerDecision)),
  };
};

/** A Goal task patch that removes `remove` and appends `add` on one list field of `goalTask`. */
export const patchGoalTaskList: {
  (
    list: GoalTaskList,
    change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  ): (goalTask: GoalTask) => GoalTaskPatch;
  (
    goalTask: GoalTask,
    list: GoalTaskList,
    change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  ): GoalTaskPatch;
} = EffectFunction.dual(
  3,
  (
    goalTask: GoalTask,
    list: GoalTaskList,
    change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  ): GoalTaskPatch => {
    const removed = HashSet.fromIterable(change.remove ?? []);
    const kept = (goalTask[list] ?? []).filter((item) => !HashSet.has(removed, item));
    const present = HashSet.fromIterable(kept);
    const added = (change.add ?? []).filter((item) => !HashSet.has(present, item));
    return { [list]: [...kept, ...added] };
  },
);

/** A Goal task not started yet moves between backlog and ready with its dependencies. */
const restatus = (goalTasks: readonly GoalTask[], goalTask: GoalTask): GoalTask =>
  Match.value(goalTask.status).pipe(
    Match.whenOr("backlog", "ready", (): GoalTask => {
      const done = HashSet.fromIterable(
        Iterable.map(
          Iterable.filter(goalTasks, (goalTask) => goalTask.status === "done"),
          (goalTask) => goalTask.id,
        ),
      );
      return {
        ...goalTask,
        status: notStartedStatus(goalTasks, (id) => HashSet.has(done, id))(goalTask),
      };
    }),
    Match.whenOr("in_progress", "verify", "developer_decision", "done", "blocked", () => goalTask),
    Match.exhaustive,
  );

const replace = (goalTasks: readonly GoalTask[], goalTask: GoalTask) => {
  const next = goalTasks.map((other) => (other.id === goalTask.id ? goalTask : other));
  return next.map((other) => (other.id === goalTask.id ? restatus(next, other) : other));
};

const moved = (goalTasks: readonly GoalTask[], from: number, index: number) => {
  const next = [...goalTasks];
  const [goalTask] = next.splice(from, 1);
  next.splice(Math.min(index, next.length), 0, ...(goalTask === undefined ? [] : [goalTask]));
  return next;
};

/**
 * Plans a user's board change against the current Plan. Dependencies are checked with the same
 * rules as write_plan, and an added or edited Goal task may name only `expectedResults` of the current
 * Goal; a refused change saves nothing.
 */
export const planBoardEdit = Effect.fnUntraced(function* (
  plan: PlanArtifact | null,
  expectedResults: readonly ExpectedResult[],
  edit: BoardEdit,
  author: BoardAuthor,
  newGoalTaskId: string,
  /** Set when an added Goal task waits for approval before the board may assign it. */
  approval?: GoalTaskApproval,
): Effect.fn.Return<
  BoardEditPlan,
  BoardEditRefused | PlanDependenciesRejected | PlanExpectedResultsRejected
> {
  if (plan === null) return yield* BoardEditRefused.make({ reason: "plan_missing" });
  if (planEnded(plan)) return yield* BoardEditRefused.make({ reason: "plan_closed" });
  if (plan.version !== edit.planVersion)
    return yield* BoardEditRefused.make({ reason: "plan_version_conflict" });
  const applied = Effect.fnUntraced(function* (
    goalTasks: readonly GoalTask[],
    detail: string,
  ): Effect.fn.Return<BoardEditPlan, PlanDependenciesRejected> {
    yield* validatePlanDependencies(goalTasks);
    return BoardEditPlan.Apply({ plan: { ...plan, goalTasks, version: plan.version + 1 }, detail });
  });
  /**
   * Expected results a patch names; a Goal task keeps the ones it named before the Goal dropped them.
   */
  const patchedExpectedResults = (goalTask: GoalTask, patch: GoalTaskPatch) =>
    validateGoalTaskExpectedResults(expectedResults, [
      { id: goalTask.id, expectedResults: patch.expectedResults ?? [] },
    ]);
  const changeGoalTask = Effect.fnUntraced(function* (goalTaskId: string, change: UserChange) {
    const goalTask = plan.goalTasks.find((goalTask) => goalTask.id === goalTaskId);
    if (goalTask === undefined)
      return yield* BoardEditRefused.make({ reason: "goal_task_missing" });
    if (goalTask.status === "done")
      return yield* BoardEditRefused.make({ reason: "goal_task_finished" });
    if (waitsForPlanner(author, goalTask.status)) {
      // A request is checked now, so the planner never receives a change it cannot apply.
      yield* UserChange.match(change, {
        Edit: ({ patch }) =>
          patchedExpectedResults(goalTask, patch).pipe(
            Effect.andThen(
              validatePlanDependencies(replace(plan.goalTasks, patched(goalTask, patch))),
            ),
          ),
        Cancel: () => Effect.void,
      });
      return BoardEditPlan.Request({ goalTaskId: goalTask.id, change });
    }
    return yield* UserChange.match(change, {
      Edit: ({ patch }) =>
        patchedExpectedResults(goalTask, patch).pipe(
          Effect.andThen(
            applied(
              replace(plan.goalTasks, patched(goalTask, patch)),
              `Goal task ${goalTask.id} edited`,
            ),
          ),
        ),
      Cancel: () =>
        applied(
          plan.goalTasks.filter((other) => other.id !== goalTask.id),
          `Goal task ${goalTask.id} cancelled`,
        ),
    });
  });
  return yield* BoardEdit.match(edit, {
    AddGoalTask: Effect.fnUntraced(function* ({ goalTask: draft, index }) {
      const goalTask: GoalTask = {
        ...draft,
        id: newGoalTaskId,
        ruleRefs: draft.ruleRefs ?? [],
        expectedResults: draft.expectedResults ?? [],
        ...optionalProperty("approval", approval),
        status: "backlog",
        evidence: [],
      };
      yield* validateGoalTaskExpectedResults(expectedResults, [goalTask]);
      const goalTasks = [...plan.goalTasks];
      goalTasks.splice(Math.min(index ?? goalTasks.length, goalTasks.length), 0, goalTask);
      return yield* applied(replace(goalTasks, goalTask), `Goal task ${newGoalTaskId} added`);
    }),
    MoveGoalTask: Effect.fnUntraced(function* ({ goalTaskId, index }) {
      const from = plan.goalTasks.findIndex((goalTask) => goalTask.id === goalTaskId);
      if (from < 0) return yield* BoardEditRefused.make({ reason: "goal_task_missing" });
      return yield* applied(
        moved(plan.goalTasks, from, index),
        `Goal task ${goalTaskId} moved to ${index + 1}`,
      );
    }),
    EditGoalTask: ({ goalTaskId, patch }) =>
      changeGoalTask(goalTaskId, UserChange.cases.Edit.make({ patch })),
    CancelGoalTask: ({ goalTaskId }) =>
      changeGoalTask(goalTaskId, UserChange.cases.Cancel.make({})),
    ClosePlan: () =>
      Effect.succeed(
        BoardEditPlan.Close({ plan: closedPlan(plan), detail: `plan v${plan.version} closed` }),
      ),
  });
});

/**
 * Status moves an author may make on a Goal task. `done` is final. A move to `backlog` or `ready` lands
 * on whichever of the two the Goal task's dependencies allow.
 */
export const goalTaskTransitions = {
  backlog: ["ready", "developer_decision", "blocked"],
  ready: ["backlog", "in_progress", "developer_decision", "blocked"],
  in_progress: ["ready", "verify", "developer_decision", "blocked"],
  verify: ["ready", "in_progress", "done", "developer_decision", "blocked"],
  developer_decision: ["backlog", "ready", "in_progress", "verify", "done", "blocked"],
  blocked: ["backlog", "ready", "developer_decision"],
  done: [],
} as const satisfies { readonly [From in GoalTaskStatus]: readonly GoalTaskStatus[] };

/** A Goal task status move. `from` is the status the author saw; a Goal task that moved since is refused. */
export interface GoalTaskTransition {
  readonly goalTaskId: string;
  readonly from: GoalTaskStatus;
  readonly to: GoalTaskStatus;
  /** History text; the move itself is described when absent. */
  readonly detail?: string;
}

/** Goal tasks not started yet follow their dependencies after a move. */
const restatusAll = (goalTasks: readonly GoalTask[]) =>
  goalTasks.map((goalTask) => restatus(goalTasks, goalTask));

/**
 * Plans a Goal task status move against the current Plan. It keeps the Plan version: a status move is
 * progress, not a change of the Plan the user edits against.
 */
export const planGoalTaskTransition = Effect.fnUntraced(function* (
  plan: PlanArtifact | null,
  transition: GoalTaskTransition,
): Effect.fn.Return<{ readonly plan: PlanArtifact; readonly detail: string }, BoardEditRefused> {
  if (plan === null) return yield* BoardEditRefused.make({ reason: "plan_missing" });
  if (planEnded(plan)) return yield* BoardEditRefused.make({ reason: "plan_closed" });
  const goalTask = plan.goalTasks.find((goalTask) => goalTask.id === transition.goalTaskId);
  if (goalTask === undefined) return yield* BoardEditRefused.make({ reason: "goal_task_missing" });
  if (goalTask.status !== transition.from)
    return yield* BoardEditRefused.make({ reason: "goal_task_status_changed" });
  const allowed: readonly GoalTaskStatus[] = goalTaskTransitions[transition.from];
  const earlyStart = transition.to === "in_progress" && startsEarly(plan.goalTasks)(goalTask);
  if (!allowed.includes(transition.to) && !earlyStart)
    return yield* BoardEditRefused.make({ reason: "goal_task_transition_invalid" });
  const goalTasks = restatusAll(
    plan.goalTasks.map((other) =>
      other.id === goalTask.id ? { ...other, status: transition.to } : other,
    ),
  );
  return {
    plan: { ...plan, goalTasks },
    detail: transition.detail ?? `Goal task ${goalTask.id} ${transition.from} -> ${transition.to}`,
  };
});

/**
 * Suspends a Goal task or resumes it. Only a Goal task not started yet is suspended: it stays in backlog,
 * and Goal orchestration never assigns it, until resumed. Like a status move it keeps the Plan version.
 */
export const planGoalTaskSuspension = Effect.fnUntraced(function* (
  plan: PlanArtifact | null,
  change: { readonly goalTaskId: string; readonly suspended: boolean },
  author: BoardAuthor,
  at: string,
): Effect.fn.Return<{ readonly plan: PlanArtifact; readonly detail: string }, BoardEditRefused> {
  if (plan === null) return yield* BoardEditRefused.make({ reason: "plan_missing" });
  if (planEnded(plan)) return yield* BoardEditRefused.make({ reason: "plan_closed" });
  const goalTask = plan.goalTasks.find((goalTask) => goalTask.id === change.goalTaskId);
  if (goalTask === undefined) return yield* BoardEditRefused.make({ reason: "goal_task_missing" });
  if (change.suspended) {
    if (goalTask.suspended !== undefined)
      return yield* BoardEditRefused.make({ reason: "goal_task_suspended" });
    if (goalTask.status !== "backlog" && goalTask.status !== "ready")
      return yield* BoardEditRefused.make({ reason: "goal_task_not_waiting" });
  } else if (goalTask.suspended === undefined)
    return yield* BoardEditRefused.make({ reason: "goal_task_not_suspended" });
  const next: GoalTask = change.suspended
    ? { ...goalTask, suspended: { by: author, at } }
    : Struct.omit(goalTask, ["suspended"]);
  return {
    plan: {
      ...plan,
      goalTasks: restatusAll(
        plan.goalTasks.map((other) => (other.id === goalTask.id ? next : other)),
      ),
    },
    detail: `Goal task ${goalTask.id} ${change.suspended ? "suspended" : "resumed"}`,
  };
});

/** Decides Goal tasks waiting for approval: approved, or the reviewer's verdict that leaves them to the user. */
export type GoalTaskApprovalChange = Data.TaggedEnum<{
  Approve: {};
  Review: { readonly review: GoalTaskApprovalReview };
}>;
export const GoalTaskApprovalChange = Data.taggedEnum<GoalTaskApprovalChange>();

/**
 * Approves Goal tasks waiting for approval, or records the auto mode reviewer's verdict on them. An
 * approved Goal task follows its dependencies again. Like suspending it keeps the Plan version.
 */
export const planGoalTaskApproval = Effect.fnUntraced(function* (
  plan: PlanArtifact | null,
  goalTaskIds: readonly string[],
  change: GoalTaskApprovalChange,
): Effect.fn.Return<{ readonly plan: PlanArtifact; readonly detail: string }, BoardEditRefused> {
  if (plan === null) return yield* BoardEditRefused.make({ reason: "plan_missing" });
  if (planEnded(plan)) return yield* BoardEditRefused.make({ reason: "plan_closed" });
  const ids = HashSet.fromIterable(goalTaskIds);
  const goalTasks = plan.goalTasks.filter((goalTask) => HashSet.has(ids, goalTask.id));
  if (goalTasks.length !== HashSet.size(ids))
    return yield* BoardEditRefused.make({ reason: "goal_task_missing" });
  if (goalTasks.some((goalTask) => goalTask.approval === undefined))
    return yield* BoardEditRefused.make({ reason: "goal_task_not_pending" });
  const withDecision = (goalTask: GoalTask): GoalTask =>
    GoalTaskApprovalChange.$match(change, {
      Approve: () => Struct.omit(goalTask, ["approval"]),
      Review: ({ review }) =>
        goalTask.approval === undefined
          ? goalTask
          : { ...goalTask, approval: { ...goalTask.approval, review } },
    });
  const listed = goalTasks.map((goalTask) => goalTask.id).join(", ");
  return {
    plan: {
      ...plan,
      goalTasks: restatusAll(
        plan.goalTasks.map((goalTask) =>
          HashSet.has(ids, goalTask.id) ? withDecision(goalTask) : goalTask,
        ),
      ),
    },
    detail: GoalTaskApprovalChange.$match(change, {
      Approve: () => `Goal tasks ${listed} approved`,
      Review: ({ review }) => `Goal tasks ${listed} left to the user: ${review.reason}`,
    }),
  };
});
