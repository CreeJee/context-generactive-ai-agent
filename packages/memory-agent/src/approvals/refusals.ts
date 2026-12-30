import { ToolFailed } from "../tools/failure.ts";

/**
 * Why a permission decision kept a call from running, as the model reads it. The call never reached
 * its tool, so nothing changed.
 */

/** The auto review blocked the call, for `reason`. */
export const blockedByReview = (reason: string) =>
  ToolFailed.make({
    code: "blocked_by_auto_review",
    tag: "AutoReviewBlocked",
    detail: reason,
    refused: true,
  });

/** The user denied the call. */
export const userDenied = ToolFailed.make({
  code: "user_denied",
  tag: "UserDenied",
  detail: "User denied this action",
  refused: true,
});

/** The call needed a review and has none. */
export const reviewMissing = ToolFailed.make({
  code: "approval_decision_missing",
  tag: "ApprovalDecisionMissing",
  detail: "The call was not reviewed, so it did not run.",
  refused: true,
});
