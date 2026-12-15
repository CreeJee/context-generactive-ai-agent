import { Context, Effect, Layer, Match, Option, Schema } from "effect";
import { PermissionClassifier } from "../permissions/classifier.ts";
import type { Project } from "../projects/projects.ts";
import { ActiveProvider } from "../providers/active-provider.ts";
import { Sessions } from "../sessions/sessions.ts";
import { msg } from "@lingui/core/runtime-macro";
import { i18n } from "../i18n.ts";
import type { CardApprovalReview } from "../workflow/card.ts";
import type { GoalArtifact, PlanStep } from "../workflow/workflow.ts";

/** Cards the planner added to a board whose project runs in the auto permission mode. */
export interface CardApprovalRequest {
  readonly project: Project;
  readonly sessionId: string;
  readonly goal: GoalArtifact;
  readonly cards: readonly PlanStep[];
}

/** What the reviewer reads: the Goal's bounds and the work each card would do. */
const ReviewedCards = Schema.Struct({
  goal: Schema.Struct({
    statement: Schema.String,
    constraints: Schema.Array(Schema.String),
    nonGoals: Schema.Array(Schema.String),
  }),
  cards: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      description: Schema.String,
      acceptanceCriteria: Schema.Array(Schema.String),
    }),
  ),
});
const encodeReviewed = Schema.encodeEffect(Schema.fromJsonString(ReviewedCards));

/** The reviewer is not asked when nothing could be read; the user decides then. */
const unreviewed: CardApprovalReview = {
  decision: "ask",
  reason: i18n._(msg`카드를 자동으로 검토하지 못해서 직접 확인이 필요합니다.`),
};

const reviewFromVerdict = (verdict: {
  readonly decision: "allow" | "ask" | "block";
  readonly reason: string;
}): Option.Option<CardApprovalReview> =>
  Match.value(verdict.decision).pipe(
    Match.when("allow", () => Option.none()),
    Match.whenOr("ask", "block", (decision) => Option.some({ decision, reason: verdict.reason })),
    Match.exhaustive,
  );

/**
 * The auto permission mode's judgement on cards the planner added: none when they may run, or the
 * review that leaves them to the user.
 */
export class CardApprovalReviewer extends Context.Service<
  CardApprovalReviewer,
  {
    readonly review: (
      request: CardApprovalRequest,
    ) => Effect.Effect<Option.Option<CardApprovalReview>>;
  }
>()("memory-agent/kanban/card-approval/CardApprovalReviewer") {
  /** The permission classifier on the planner's model reviews the cards as one call. */
  static readonly layer = Layer.effect(
    CardApprovalReviewer,
    Effect.gen(function* () {
      const classifier = yield* PermissionClassifier;
      const active = yield* ActiveProvider;
      const sessions = yield* Sessions;
      return {
        review: Effect.fn("CardApprovalReviewer.review")(
          function* (request: CardApprovalRequest) {
            const session = yield* sessions.get(request.sessionId);
            const selection = yield* active.selectedFor("planner", session.model);
            return yield* Option.match(Option.fromNullishOr(selection), {
              onNone: () => Effect.succeedSome(unreviewed),
              onSome: (plannerModel) =>
                encodeReviewed({ goal: request.goal, cards: request.cards }).pipe(
                  Effect.flatMap((argumentsJson) =>
                    classifier.classify({
                      project: request.project,
                      sessionId: request.sessionId,
                      selection: plannerModel,
                      toolName: "add_kanban_cards",
                      argumentsJson,
                    }),
                  ),
                  Effect.map(reviewFromVerdict),
                ),
            });
          },
          // Fails closed: anything that keeps the review from running leaves the cards to the user.
          Effect.catch(() => Effect.succeedSome(unreviewed)),
          Effect.catchDefect(() => Effect.succeedSome(unreviewed)),
        ),
      };
    }),
  );
}
