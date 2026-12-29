import { Context, Effect, Layer, Match, Option, Schema } from "effect";
import { PermissionClassifier } from "../permissions/classifier.ts";
import type { Project } from "../projects/projects.ts";
import { ActiveProvider } from "../providers/active-provider.ts";
import { Sessions } from "../sessions/sessions.ts";
import { msg } from "@lingui/core/runtime-macro";
import { i18n } from "../i18n.ts";
import type { GoalTaskApprovalReview } from "../workflow/goal-task.ts";
import type { GoalArtifact, GoalTask } from "../workflow/workflow.ts";

/** Goal tasks the planner added to a board whose project runs in the auto permission mode. */
export interface GoalTaskApprovalRequest {
  readonly project: Project;
  readonly sessionId: string;
  readonly goal: GoalArtifact;
  readonly goalTasks: readonly GoalTask[];
}

/** What the reviewer reads: the Goal's bounds and the work each Goal task would do. */
const ReviewedGoalTasks = Schema.Struct({
  goal: Schema.Struct({
    statement: Schema.String,
    constraints: Schema.Array(Schema.String),
    nonGoals: Schema.Array(Schema.String),
  }),
  goalTasks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      description: Schema.String,
      acceptanceCriteria: Schema.Array(Schema.String),
    }),
  ),
});
const encodeReviewed = Schema.encodeEffect(Schema.fromJsonString(ReviewedGoalTasks));

/** The reviewer is not asked when nothing could be read; the user decides then. */
const unreviewed: GoalTaskApprovalReview = {
  decision: "ask",
  reason: i18n._(msg`Goal 태스크를 자동으로 검토하지 못해서 직접 확인이 필요합니다.`),
};

const reviewFromVerdict = (verdict: {
  readonly decision: "allow" | "ask" | "block";
  readonly reason: string;
}): Option.Option<GoalTaskApprovalReview> =>
  Match.value(verdict.decision).pipe(
    Match.when("allow", () => Option.none()),
    Match.whenOr("ask", "block", (decision) => Option.some({ decision, reason: verdict.reason })),
    Match.exhaustive,
  );

/**
 * The auto permission mode's judgement on Goal tasks the planner added: none when they may run, or the
 * review that leaves them to the user.
 */
export class GoalTaskApprovalReviewer extends Context.Service<
  GoalTaskApprovalReviewer,
  {
    readonly review: (
      request: GoalTaskApprovalRequest,
    ) => Effect.Effect<Option.Option<GoalTaskApprovalReview>>;
  }
>()("memory-agent/goal-board/goal-task-approval/GoalTaskApprovalReviewer") {
  /** The permission classifier on the planner's model reviews the Goal tasks as one call. */
  static readonly layer = Layer.effect(
    GoalTaskApprovalReviewer,
    Effect.gen(function* () {
      const classifier = yield* PermissionClassifier;
      const active = yield* ActiveProvider;
      const sessions = yield* Sessions;
      return {
        review: Effect.fn("GoalTaskApprovalReviewer.review")(
          function* (request: GoalTaskApprovalRequest) {
            const session = yield* sessions.get(request.sessionId);
            const selection = yield* active.selectedFor("planner", session.model);
            return yield* Option.match(Option.fromNullishOr(selection), {
              onNone: () => Effect.succeedSome(unreviewed),
              onSome: (plannerModel) =>
                encodeReviewed({ goal: request.goal, goalTasks: request.goalTasks }).pipe(
                  Effect.flatMap((argumentsJson) =>
                    classifier.classify({
                      project: request.project,
                      sessionId: request.sessionId,
                      selection: plannerModel,
                      toolName: "add_goal_tasks",
                      argumentsJson,
                    }),
                  ),
                  Effect.map(reviewFromVerdict),
                ),
            });
          },
          // Fails closed: anything that keeps the review from running leaves the Goal tasks to the user.
          Effect.catch(() => Effect.succeedSome(unreviewed)),
          Effect.catchDefect(() => Effect.succeedSome(unreviewed)),
        ),
      };
    }),
  );
}
