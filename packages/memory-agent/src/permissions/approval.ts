import { Context, Effect, HashSet, Layer, Match, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import type { StoredInterruptPayload } from "../chat-store/schema.ts";
import { asRunFailed, type RunHook } from "../loop/run.ts";
import { type Admission, CallResult } from "../loop/scheduler.ts";
import { InterruptAnswer } from "../loop/store.ts";
import type { ModelSelection } from "../providers/contracts.ts";
import type { Project } from "../projects/projects.ts";
import { PermissionClassifier } from "./classifier.ts";
import { blockedByReview, reviewMissing, userDenied } from "./refusals.ts";
import { i18n } from "../i18n.ts";
import {
  answeredReason,
  askEveryCallReason,
  PermissionReviews,
  type PermissionReview,
} from "./reviews.ts";

export interface PermissionApprovalBinding {
  readonly project: Project;
  readonly sessionId: string;
  readonly selection: ModelSelection;
  /** Tools whose every call this permission approval hook decides. */
  readonly approvalTools: HashSet.HashSet<string>;
  /**
   * `classifier`: the permission review decides first and asks the user only when unsure (`auto`
   * mode). `user`: every call asks the user (tools without a static approval in `ask` mode, such
   * as MCP tools).
   */
  readonly decider: "classifier" | "user";
}

/** A reviewed call, with its arguments as the model wrote them, which its review keeps. */
interface ReviewedCall {
  readonly id: string;
  readonly name: string;
  readonly written: string;
}

/** Why a call does not run, as the model reads it in place of a result. */
const refusal = (review: Option.Option<PermissionReview>) =>
  Match.value(Option.getOrNull(review)).pipe(
    Match.when({ decision: "block" }, ({ reason }) => blockedByReview(reason)),
    Match.when({ decision: "denied" }, () => userDenied),
    Match.orElse(() => reviewMissing),
  );

/** Why the user is asked: the review was unsure, or the tool asks on every call. */
interface Asking {
  readonly reason: string;
  readonly askedBy: "review" | "every_call";
}

/** The schema of the user's answer, as the stored interrupt carries it. */
const reviewResponseSchema = {
  type: "object",
  properties: { approved: { type: "boolean" } },
  required: ["approved"],
  additionalProperties: false,
};

/** The decision in force lets the call run. */
const isAllowed = (review: Option.Option<PermissionReview>) =>
  Option.exists(review, ({ decision }) => decision === "allow" || decision === "approved");

const approvalDecisionOf = (approved: boolean) => {
  if (approved) return "approved" as const;
  return "denied" as const;
};

/**
 * One run's permission approval state: the review in force for a call, and the review a call gets
 * when it has none. Everything decided is appended to the review log, which a resumed run reads.
 */
const reviewerFor = Effect.fnUntraced(function* (binding: PermissionApprovalBinding) {
  const classifier = yield* PermissionClassifier;
  const reviews = yield* PermissionReviews;
  const { sessionId } = binding;

  const record = (
    call: ReviewedCall,
    review: Pick<PermissionReview, "decision" | "decidedBy" | "reason">,
  ) =>
    reviews.record({
      sessionId,
      toolCallId: call.id,
      toolName: call.name,
      input: call.written,
      ...review,
    });

  /** The review in force for the call; one for other arguments or another tool does not count. */
  const reviewOf = (call: ReviewedCall) =>
    Effect.map(reviews.latest(sessionId, call.id), (latest) =>
      Option.filter(
        Option.fromNullishOr(latest),
        (review) => review.toolName === call.name && review.input === call.written,
      ),
    );

  /**
   * The review the call is decided by, the classifier's when it had none; none when the user
   * decides every call of its tool.
   */
  const decisionOf = (call: ReviewedCall) =>
    Effect.flatMap(
      reviewOf(call),
      Option.match({
        onSome: Effect.succeedSome,
        onNone: () => {
          if (binding.decider === "user") return Effect.succeedNone;
          return classifier
            .classify({
              project: binding.project,
              sessionId,
              selection: binding.selection,
              toolName: call.name,
              argumentsJson: call.written,
            })
            .pipe(
              Effect.flatMap(({ decision, decidedBy, reason }) =>
                record(call, { decision, decidedBy, reason }),
              ),
              Effect.asSome,
            );
        },
      }),
    );

  /** Why the user is asked about the call, or none when the decision needs no one. */
  const askingOf = (decision: Option.Option<PermissionReview>) =>
    Option.match(decision, {
      onNone: () =>
        Option.some<Asking>({ reason: i18n._(askEveryCallReason), askedBy: "every_call" }),
      onSome: ({ decision, reason }) =>
        Option.liftPredicate<Asking>({ reason, askedBy: "review" }, () => decision === "ask"),
    });

  /** The user's answers to the reviews a resumed run brings, each its own append. */
  const answered = (
    answers: ReadonlyArray<{ readonly call: ReviewedCall; readonly approved: boolean }>,
  ) =>
    Effect.forEach(
      answers,
      ({ call, approved }) =>
        record(call, {
          decision: approvalDecisionOf(approved),
          decidedBy: "user",
          reason: i18n._(answeredReason(approved)),
        }),
      { discard: true, concurrency: 1 },
    );

  return { reviewOf, decisionOf, askingOf, answered };
});

/** The interrupt that asks the user about an approval-required call. */
const askUser = (call: ReviewedCall, { reason, askedBy }: Asking) =>
  Effect.map(
    Effect.flatMap(SecureRandom.SecureRandom, (crypto) => crypto.uuidV7()),
    (id): Admission<StoredInterruptPayload> =>
      CallResult.Waiting({
        request: {
          id: `interrupt-${id}`,
          reason: "permission_review",
          message: reason,
          responseSchema: reviewResponseSchema,
          metadata: {
            payload: {
              toolCallId: call.id,
              toolName: call.name,
              arguments: call.written,
              reason,
              askedBy,
            },
          },
        },
      }),
  );

/**
 * The permission approval hook of an Effect AI run. A call waiting on the user does not hold the
 * others back: each call is decided on its own, and the user is asked about those the review cannot
 * decide.
 */
export const createPermissionApprovalHook = Effect.fnUntraced(function* (
  binding: PermissionApprovalBinding,
): Effect.fn.Return<
  RunHook<SecureRandom.SecureRandom>,
  never,
  PermissionClassifier | PermissionReviews
> {
  const reviewer = yield* reviewerFor(binding);
  return {
    // A cancelled question counts as the user's refusal.
    started: (_scope, resumed) =>
      reviewer
        .answered(
          resumed.flatMap(({ interrupt: { payload }, answer }) => {
            if (payload.reason !== "permission_review") return [];
            return [
              {
                call: {
                  id: payload.metadata.payload.toolCallId,
                  name: payload.metadata.payload.toolName,
                  written: payload.metadata.payload.arguments,
                },
                approved: InterruptAnswer.$match(answer, {
                  Resolved: ({ response }) => response.approved,
                  Cancelled: () => false,
                }),
              },
            ];
          }),
        )
        .pipe(Effect.mapError(asRunFailed)),

    admit: (_scope, { call: { id, name }, written, requiresApproval }) => {
      if (!requiresApproval || !HashSet.has(binding.approvalTools, name)) {
        return Effect.succeedNone;
      }
      const call: ReviewedCall = { id, name, written };
      return Effect.flatMap(reviewer.decisionOf(call), (decision) =>
        Option.match(reviewer.askingOf(decision), {
          onSome: (asking) => Effect.asSome(askUser(call, asking)),
          onNone: () => {
            if (isAllowed(decision)) return Effect.succeedNone;
            return Effect.succeedSome(CallResult.Refused({ failure: refusal(decision) }));
          },
        }),
      ).pipe(Effect.mapError(asRunFailed));
    },
  };
});

const make = Effect.gen(function* () {
  const context = yield* Effect.context<PermissionClassifier | PermissionReviews>();
  return {
    /** The permission approval hook of one Effect AI run. */
    hookFor: (binding: PermissionApprovalBinding) =>
      Effect.provideContext(createPermissionApprovalHook(binding), context),
  };
});

/** `auto` permission mode: classify each approval-required call, ask only when the verdict says so. */
export class PermissionApproval extends Context.Service<
  PermissionApproval,
  Effect.Success<typeof make>
>()("memory-agent/permissions/approval/PermissionApproval") {
  static readonly layer = Layer.effect(PermissionApproval, make);
}
